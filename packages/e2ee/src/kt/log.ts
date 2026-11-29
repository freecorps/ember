/**
 * Key Transparency in `e2eeComponent` (docs/design/e2ee.md §10, contracts.md "E2EE" › "Key Transparency"): the log
 * engine of `kt/core.ts` over the component's rows, in every shard that holds chains: the org's shard (`org:<orgId>`)
 * and the directory (`users` in `global:main`, or `users:<userId>` in `e2ee_dir:<userId>`). Opt-in: nothing here
 * runs, and no row is written, unless the install sets `config.kt`.
 *
 * ## Cadence (no pressure on `global:main`)
 * An append (`org.append`, `directory.append`) marks its entity pending (one row, once) and, if no batch is
 * scheduled for the log, schedules one (`kt.publish`, `batchDelayMs` later: a debounce on the shard's own
 * scheduler, its alarm). A batch publishes every pending step (`KT_LIMITS`: 128 entities per epoch, 8 epochs per
 * batch; more pending → another batch right away) and signs ONE STH. So the replicated directory's shard writes one
 * batch per `batchDelayMs` at most, whatever the rate of appends, and a recent link is never left out: it is pending
 * until a batch maps it. A client that must know the head is current (a `legacy_import`, PR 5) waits for it.
 *
 * ## Cost per batch (PLAN §19; DO limits: 1 s CPU, ~8k rows written)
 * Per entity moved: `depth + 1` SMT rows (`depth` ≈ log2(entities): ~17 for 100k) + 1 entry + 1 update record +
 * the pending row; per epoch: 1 leaf + ~1 log node; per batch: the log's row. About 22 rows and ~25 SHA-256 per
 * entity at 100k entities, so a full batch (128 entities) is ~2.8k rows and a few ms of hashing, plus one signature.
 *
 * ## Serving
 * `kt.proof` (what a client verifies a head with: `verifyWithKt`), `kt.sth`, `kt.consistency` (gossip), and
 * `kt.submission` (what a witness admits; anyone may relay it). `kt.submit` is the action that relays it to the
 * install's witness (`config.kt.witnessUrl`), scheduled after every batch.
 */
import { componentBuilders, defineTable, v } from "@freecorps/ember-server";
import type { Bytes } from "../crypto/bytes.ts";
import { cryptoFailed } from "../errors.ts";
import { generateSigningKeyPair, type SignatureSuite } from "../crypto/ed25519.ts";
import type { ParsedLink, SigchainName, SignedLink, UserEvent } from "../sigchain.ts";
import { consistencyBetween, KT_LIMITS, proofBundle, publishBatch, submissionFrom, type KtChainSource, type KtHead, type KtLogState, type KtLogStore, type KtStoredUpdate } from "./core.ts";
import { verifyIdpAssertion, type KtLogLeaf, type SignedSth } from "./sth.ts";
import type { MapEntry, SmtNode, SmtStore } from "./smt.ts";
import { httpWitness } from "./witness.ts";

// ------------------------------------------------------------------------------------------------ config

/** `config.kt` of the install (absent: Key Transparency off, no row written). */
export type KtConfig = {
  /** Debounce of a batch after an append (default 2000 ms). */
  batchDelayMs?: number;
  /** The log keys' suite (default `classic`; `pq-hybrid` for hybrid STH signatures). */
  suite?: SignatureSuite;
  /** The witness `kt.submit` relays batches to (`witnessHttpHandler`'s base URL). */
  witnessUrl?: string;
  /**
   * The identity providers whose assertions a user's `init` / `recovery_reset` must carry, by issuer (the public key
   * of the app's assertion signer, `issueIdpAssertion`). Checked on append (signature, binding, `now ≤ exp`), and again
   * by the witness, which also refuses a reused `jti`. Set the same keys on the witness (`idpKeys`).
   */
  idpKeys?: Record<string, { suite: SignatureSuite; publicKey: Uint8Array }>;
  /** A user's `init` must carry an assertion too (default: false; a `recovery_reset` always must once `idpKeys` is set). */
  requireInitAssertion?: boolean;
};
const vSuite = v.union(v.literal("classic"), v.literal("pq-hybrid"));
export const vKtConfig = v.optional(
  v.object({
    batchDelayMs: v.optional(v.number()),
    suite: v.optional(vSuite),
    witnessUrl: v.optional(v.string()),
    idpKeys: v.optional(v.record(v.object({ suite: vSuite, publicKey: v.bytes() }))),
    requireInitAssertion: v.optional(v.boolean()),
  }),
);

const DEFAULT_BATCH_DELAY_MS = 2000;
/** A scheduled batch that has not run after this long failed: the next append schedules another (liveness). */
const STALE_SCHEDULE_MS = 60_000;

// ------------------------------------------------------------------------------------------------ tables

const vEntry = v.object({ chainGen: v.number(), latestSeq: v.number(), latestSigchainHash: v.bytes(), entryTimestamp: v.number(), genTimestamp: v.number() });

/** The component's Key Transparency tables (merged into its schema; one set per shard, a `logId` column). */
export const ktTables = {
  /** One row per log: size, roots, latest STH, whether a batch is scheduled. */
  kt_log: defineTable({
    logId: v.string(),
    treeSize: v.number(),
    logRoot: v.optional(v.bytes()),
    mapRoot: v.optional(v.bytes()),
    timestamp: v.number(),
    sthSuite: v.optional(v.string()),
    sthKey: v.optional(v.bytes()),
    sthSig: v.optional(v.bytes()),
    scheduled: v.boolean(),
    /** When the pending batch was scheduled: one older than `STALE_SCHEDULE_MS` (a batch that failed) is rescheduled. */
    scheduledAt: v.optional(v.number()),
  }).index("by_log", ["logId"]),
  /** The log's signing key (the server's: an STH signature makes equivocation provable, it is no trust anchor). */
  kt_log_keys: defineTable({ logId: v.string(), suite: v.string(), secretKey: v.bytes() }).index("by_log", ["logId"]),
  /** RFC 6962 perfect subtrees (level 0: the leaves). */
  kt_log_nodes: defineTable({ logId: v.string(), level: v.number(), index: v.number(), hash: v.bytes() }).index("by_pos", ["logId", "level", "index"]),
  /** One row per epoch (log leaf): its map root and timestamp. */
  kt_epochs: defineTable({ logId: v.string(), index: v.number(), mapRoot: v.bytes(), timestamp: v.number() }).index("by_index", ["logId", "index"]),
  /** The SMT's non-empty nodes, by path. */
  kt_smt: defineTable({ logId: v.string(), path: v.string(), kind: v.string(), hash: v.bytes(), key: v.optional(v.bytes()), valueHash: v.optional(v.bytes()) }).index("by_path", ["logId", "path"]),
  /** Each entity's current entry. */
  kt_entries: defineTable({ logId: v.string(), chain: v.string(), entity: v.string(), ...vEntry.fields }).index("by_entity", ["logId", "chain", "entity"]),
  /** Each epoch's updates with their update proofs (what a witness checks). */
  kt_updates: defineTable({ logId: v.string(), index: v.number(), ord: v.number(), chain: v.string(), entity: v.string(), old: v.optional(vEntry), next: vEntry, proof: v.bytes() }).index("by_epoch", ["logId", "index", "ord"]),
  /** Entities whose head the map does not hold yet. */
  kt_pending: defineTable({ logId: v.string(), chain: v.string(), entity: v.string() }).index("by_entity", ["logId", "chain", "entity"]),
};

// ------------------------------------------------------------------------------------------- the rows

type Row = Record<string, unknown> & { _id: string };
interface Range {
  eq(field: string, value: unknown): Range;
  gte(field: string, value: unknown): Range;
  lte(field: string, value: unknown): Range;
}
interface LooseQuery {
  withIndex(name: string, f?: (q: Range) => Range): LooseQuery;
  order(o: "asc" | "desc"): LooseQuery;
  first(): Row | null;
  collect(): Row[];
  take(n: number): Row[];
}
interface LooseReader {
  query(table: string): LooseQuery;
}
interface LooseDb extends LooseReader {
  insert(table: string, doc: Record<string, unknown>): string;
  patch(id: string, doc: Record<string, unknown>): void;
  replace(id: string, doc: Record<string, unknown>): void;
  delete(id: string): void;
}
type KtCtx = { db: unknown; now: number; component?: { config?: unknown }; scheduler?: { runAfter(ms: number, fn: string, args: unknown): string } };

const configOf = (ctx: KtCtx): KtConfig | undefined => (ctx.component?.config as { kt?: KtConfig } | undefined)?.kt;
const toEntry = (r: Record<string, unknown>): MapEntry => ({ chainGen: r.chainGen as number, latestSeq: r.latestSeq as number, latestSigchainHash: r.latestSigchainHash as Bytes, entryTimestamp: r.entryTimestamp as number, genTimestamp: r.genTimestamp as number });
const entryRow = (e: MapEntry) => ({ chainGen: e.chainGen, latestSeq: e.latestSeq, latestSigchainHash: e.latestSigchainHash, entryTimestamp: e.entryTimestamp, genTimestamp: e.genTimestamp });

/** The chain table of a log (`org:` → `org_sigchain`; `users` → `user_sigchain`; `users:` → `dir_user_sigchain`). */
function chainTable(logId: string): { table: string; key: string } {
  if (logId.startsWith("org:")) return { table: "org_sigchain", key: "orgId" };
  if (logId.startsWith("users:")) return { table: "dir_user_sigchain", key: "userId" };
  return { table: "user_sigchain", key: "userId" };
}

const logRow = (db: LooseReader, logId: string) =>
  db
    .query("kt_log")
    .withIndex("by_log", (q) => q.eq("logId", logId))
    .first();

/** The log engine's store and chain source over the component's rows (`db` read-only for queries). */
function rowsOf(db: LooseReader, logId: string, writable: LooseDb | null, ctx: KtCtx): KtLogStore & KtChainSource {
  const w = () => {
    if (!writable) throw cryptoFailed("internal");
    return writable;
  };
  const smt: SmtStore = {
    get(path) {
      const r = db
        .query("kt_smt")
        .withIndex("by_path", (q) => q.eq("logId", logId).eq("path", path))
        .first();
      if (!r) return null;
      return r.kind === "leaf" ? { kind: "leaf", hash: r.hash as Bytes, key: r.key as Bytes, valueHash: r.valueHash as Bytes } : { kind: "node", hash: r.hash as Bytes };
    },
    put(path, node: SmtNode) {
      const r = db
        .query("kt_smt")
        .withIndex("by_path", (q) => q.eq("logId", logId).eq("path", path))
        .first();
      const doc = node.kind === "leaf" ? { logId, path, kind: "leaf", hash: node.hash, key: node.key, valueHash: node.valueHash } : { logId, path, kind: "node", hash: node.hash };
      if (r) w().replace(r._id, doc);
      else w().insert("kt_smt", doc);
    },
  };
  const { table, key } = chainTable(logId);
  const chainRow = (entity: string, chainGen?: number, seq?: number) =>
    db
      .query(table)
      .withIndex("by_pos", (q) => {
        let r = q.eq(key, entity);
        if (chainGen !== undefined) r = r.eq("chainGen", chainGen);
        if (seq !== undefined) r = r.eq("seq", seq);
        return r;
      })
      .order("desc")
      .first();
  const head = (r: Row | null): KtHead | null => (r ? { chainGen: r.chainGen as number, seq: r.seq as number, hash: r.hash as Bytes } : null);
  return {
    smt,
    state(): KtLogState | null {
      const r = logRow(db, logId);
      if (!r || (r.treeSize as number) === 0) return null;
      const sth: SignedSth | null = r.sthSig
        ? { logId, treeSize: r.treeSize as number, logRoot: r.logRoot as Bytes, mapRoot: r.mapRoot as Bytes, timestamp: r.timestamp as number, logKey: { suite: r.sthSuite as SignatureSuite, publicKey: r.sthKey as Bytes }, sig: r.sthSig as Bytes }
        : null;
      return { logId, treeSize: r.treeSize as number, logRoot: r.logRoot as Bytes, mapRoot: r.mapRoot as Bytes, timestamp: r.timestamp as number, sth };
    },
    setState(s) {
      const r = logRow(db, logId);
      const doc = { logId, treeSize: s.treeSize, logRoot: s.logRoot, mapRoot: s.mapRoot, timestamp: s.timestamp, ...(s.sth ? { sthSuite: s.sth.logKey.suite, sthKey: s.sth.logKey.publicKey, sthSig: s.sth.sig } : {}) };
      if (r) w().patch(r._id, doc);
      else w().insert("kt_log", { ...doc, scheduled: false });
    },
    logNode: (level, index) => {
      const r = db
        .query("kt_log_nodes")
        .withIndex("by_pos", (q) => q.eq("logId", logId).eq("level", level).eq("index", index))
        .first();
      if (!r) throw cryptoFailed("internal");
      return r.hash as Bytes;
    },
    putLogNode(level, index, hash) {
      w().insert("kt_log_nodes", { logId, level, index, hash });
    },
    epoch(index): KtLogLeaf | null {
      const r = db
        .query("kt_epochs")
        .withIndex("by_index", (q) => q.eq("logId", logId).eq("index", index))
        .first();
      return r ? { index, mapRoot: r.mapRoot as Bytes, timestamp: r.timestamp as number } : null;
    },
    putEpoch(leaf) {
      w().insert("kt_epochs", { logId, index: leaf.index, mapRoot: leaf.mapRoot, timestamp: leaf.timestamp });
    },
    entry(chain, entity) {
      const r = db
        .query("kt_entries")
        .withIndex("by_entity", (q) => q.eq("logId", logId).eq("chain", chain).eq("entity", entity))
        .first();
      return r ? toEntry(r) : null;
    },
    putEntry(chain, entity, e) {
      const r = db
        .query("kt_entries")
        .withIndex("by_entity", (q) => q.eq("logId", logId).eq("chain", chain).eq("entity", entity))
        .first();
      if (r) w().patch(r._id, entryRow(e));
      else w().insert("kt_entries", { logId, chain, entity, ...entryRow(e) });
    },
    updates(index): KtStoredUpdate[] {
      return db
        .query("kt_updates")
        .withIndex("by_epoch", (q) => q.eq("logId", logId).eq("index", index))
        .collect()
        .map((r) => ({ chain: r.chain as SigchainName, entity: r.entity as string, old: r.old ? toEntry(r.old as Record<string, unknown>) : null, next: toEntry(r.next as Record<string, unknown>), proof: r.proof as Bytes }));
    },
    putUpdate(index, ord, u) {
      w().insert("kt_updates", { logId, index, ord, chain: u.chain, entity: u.entity, ...(u.old ? { old: entryRow(u.old) } : {}), next: entryRow(u.next), proof: u.proof });
    },
    signingKey() {
      const r = db
        .query("kt_log_keys")
        .withIndex("by_log", (q) => q.eq("logId", logId))
        .first();
      if (r) return { suite: r.suite as SignatureSuite, secretKey: r.secretKey as Bytes };
      const suite = configOf(ctx)?.suite ?? "classic";
      const k = generateSigningKeyPair(suite);
      w().insert("kt_log_keys", { logId, suite, secretKey: k.secretKey });
      return { suite, secretKey: k.secretKey };
    },
    // KtChainSource
    head: (_chain, entity) => head(chainRow(entity)),
    genHead: (_chain, entity, chainGen) => head(chainRow(entity, chainGen)),
    linkHash: (_chain, entity, chainGen, seq) => (chainRow(entity, chainGen, seq)?.hash as Bytes | undefined) ?? null,
    links: (_chain, entity, chainGen, toSeq): SignedLink[] =>
      db
        .query(table)
        .withIndex("by_pos", (q) => q.eq(key, entity).eq("chainGen", chainGen).gte("seq", 1).lte("seq", toSeq))
        .collect()
        .map((r) => ({ body: r.body as Bytes, sigs: r.sigs as Bytes[] })),
  };
}

// ------------------------------------------------------------------------------------------ the append hook

/**
 * The server's check of a user link's IdP assertion (with `config.kt.idpKeys`): a `recovery_reset` (and, with
 * `requireInitAssertion`, an `init`) must carry one bound to its `(user, chainGen, 1, Master Identity Key)`, signed by a
 * configured issuer and not expired at `ctx.now`. True when refused. Defense in depth: the witness checks it again
 * (and the `jti`), and clients check it against the generation's `genTimestamp`.
 */
export function ktAssertionRefused(ctx: KtCtx, link: ParsedLink): boolean {
  const cfg = configOf(ctx);
  if (!cfg?.idpKeys || link.chain !== "user" || link.seq !== 1) return false;
  const e = link.event as UserEvent;
  if (e.type !== "recovery_reset" && !(e.type === "init" && cfg.requireInitAssertion === true)) return false;
  if (e.type !== "recovery_reset" && e.type !== "init") return false;
  try {
    verifyIdpAssertion(e.assertion, { chain: "user", entity: link.entity, chainGen: link.chainGen, rootKey: e.masterKey }, cfg.idpKeys);
  } catch {
    return true;
  }
  return ctx.now > e.assertion!.exp;
}

const PUBLISH = "kt:publish";
const SUBMIT = "kt:submit";

/**
 * Called by every chain append of the component (same transaction): marks the entity pending and schedules a batch if
 * none is. A no-op unless the install sets `config.kt`. 1–2 rows the first time an entity is pending in a batch window.
 */
export function ktOnAppend(ctx: KtCtx, logId: string, chain: SigchainName, entity: string): void {
  const cfg = configOf(ctx);
  if (!cfg) return;
  const db = ctx.db as LooseDb;
  const p = db
    .query("kt_pending")
    .withIndex("by_entity", (q) => q.eq("logId", logId).eq("chain", chain).eq("entity", entity))
    .first();
  if (!p) db.insert("kt_pending", { logId, chain, entity });
  const r = logRow(db, logId);
  const delay = cfg.batchDelayMs ?? DEFAULT_BATCH_DELAY_MS;
  if (r?.scheduled === true && ctx.now - ((r.scheduledAt as number | undefined) ?? 0) < delay + STALE_SCHEDULE_MS) return;
  if (r) db.patch(r._id, { scheduled: true, scheduledAt: ctx.now });
  else db.insert("kt_log", { logId, treeSize: 0, timestamp: 0, scheduled: true, scheduledAt: ctx.now });
  ctx.scheduler?.runAfter(delay, PUBLISH, { logId });
}

// ------------------------------------------------------------------------------------------------ functions

const { query, mutation, action } = componentBuilders();
const anyValue = v.any();

/** The `kt.*` functions of `e2eeComponent`. */
export const ktFunctions = {
  /**
   * Runs one batch for `logId` in this shard (scheduled by the append hook; also callable to publish now). Returns the
   * epochs published and whether entities are still pending (then another batch is already scheduled).
   */
  publish: mutation({
    args: { logId: v.string() },
    returns: v.object({ epochs: v.number(), pending: v.number(), treeSize: v.number() }),
    handler: (ctx, a) => {
      const c = ctx as unknown as KtCtx;
      const db = c.db as LooseDb;
      const pendingRows = db
        .query("kt_pending")
        .withIndex("by_entity", (q) => q.eq("logId", a.logId))
        .take(KT_LIMITS.updatesPerEpoch * KT_LIMITS.epochsPerBatch);
      const store = rowsOf(db, a.logId, db, c);
      const res = publishBatch(
        store,
        store,
        a.logId,
        pendingRows.map((r) => ({ chain: r.chain as SigchainName, entity: r.entity as string })),
        c.now,
      );
      const still = new Set(res.pending.map((p) => `${p.chain}\u0000${p.entity}`));
      for (const r of pendingRows) if (!still.has(`${r.chain as string}\u0000${r.entity as string}`)) db.delete(r._id);
      // Rows still pending (the ones this batch could not finish, and any beyond the ones it read).
      const more =
        db
          .query("kt_pending")
          .withIndex("by_entity", (q) => q.eq("logId", a.logId))
          .first() !== null;
      const row = logRow(db, a.logId);
      if (row) db.patch(row._id, { scheduled: more, scheduledAt: c.now });
      if (more) c.scheduler?.runAfter(0, PUBLISH, { logId: a.logId });
      if (res.epochs > 0 && configOf(c)?.witnessUrl) c.scheduler?.runAfter(0, SUBMIT, { logId: a.logId });
      return { epochs: res.epochs, pending: res.pending.length, treeSize: res.state?.treeSize ?? 0 };
    },
  }),
  /** The log's latest STH (null before the first batch). */
  sth: query({
    args: { logId: v.string() },
    returns: anyValue,
    handler: (ctx, a) => rowsOf((ctx as unknown as KtCtx).db as LooseReader, a.logId, null, ctx as unknown as KtCtx).state()?.sth ?? null,
  }),
  /**
   * What a client verifies an entity's head with (`verifyWithKt`): the latest STH, its last leaf and inclusion proof,
   * the entity's map proof and entry, and the consistency proof from `fromSize` (the client's pinned size).
   */
  proof: query({
    args: { logId: v.string(), chain: v.union(v.literal("user"), v.literal("org")), entity: v.string(), fromSize: v.optional(v.number()) },
    returns: anyValue,
    handler: (ctx, a) => proofBundle(rowsOf((ctx as unknown as KtCtx).db as LooseReader, a.logId, null, ctx as unknown as KtCtx), a.chain, a.entity, a.fromSize),
  }),
  /** A consistency proof between two sizes (gossip between clients holding different STHs). */
  consistency: query({
    args: { logId: v.string(), from: v.number(), to: v.number() },
    returns: v.array(v.bytes()),
    handler: (ctx, a) => consistencyBetween(rowsOf((ctx as unknown as KtCtx).db as LooseReader, a.logId, null, ctx as unknown as KtCtx), a.from, a.to),
  }),
  /** What a witness admits from `fromSize` (its `highestSth.treeSize`), at most 16 epochs: relay it as is. */
  submission: query({
    args: { logId: v.string(), fromSize: v.number() },
    returns: anyValue,
    handler: (ctx, a) => {
      const store = rowsOf((ctx as unknown as KtCtx).db as LooseReader, a.logId, null, ctx as unknown as KtCtx);
      return submissionFrom(store, store, a.logId, a.fromSize);
    },
  }),
  /**
   * Relays the log's pending epochs to the install's witness (`config.kt.witnessUrl`): reads its `highestSth`, then
   * submits from there until caught up. Scheduled after every batch. Returns the witness's tree size, or null when the
   * witness is unreachable or refused (the next batch retries; a refusal is a signal for the operator).
   */
  submit: action({
    args: { logId: v.string() },
    returns: v.nullable(v.number()),
    handler: async (ctx, a) => {
      const url = ((ctx as unknown as KtCtx).component?.config as { kt?: KtConfig } | undefined)?.kt?.witnessUrl;
      if (!url) return null;
      const w = httpWitness(url);
      const run = ctx as unknown as { runQuery(fn: string, args: unknown): Promise<unknown> };
      try {
        let size = (await w.highest(a.logId))?.treeSize ?? 0;
        for (let i = 0; i < 64; i++) {
          const sub = (await run.runQuery("kt:submission", { logId: a.logId, fromSize: size })) as Parameters<typeof w.submit>[0] | null;
          if (!sub) return size;
          size = (await w.submit(sub)).treeSize;
        }
        return size;
      } catch {
        return null;
      }
    },
  }),
};
