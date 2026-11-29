/**
 * Key Transparency in `e2eeComponent` (docs/design/e2ee.md §10, contracts.md "E2EE" › "Key Transparency"): the log
 * engine of `kt/core.ts` over the component's rows, in every shard that holds chains: the org's shard (`org:<orgId>`)
 * and the directory (`users` in `global:main`, or `users:<userId>` in `e2ee_dir:<userId>`). Opt-in: nothing here
 * runs, and no row is written, unless the install sets `config.kt`.
 *
 * ## Cadence (no pressure on `global:main`)
 * An append (`org.append`, `directory.append`) marks its entity pending (one row, once) and, if no batch is
 * scheduled for the log, schedules one (`kt.publish`, `batchDelayMs` later: a debounce on the shard's own
 * scheduler, its alarm). A batch publishes pending steps (`KT_LIMITS`: up to 128 entities per epoch, 8 epochs, within
 * `KT_BATCH_BUDGET`) and signs ONE STH; work left over (a backlog larger than one batch) goes to a follow-up batch
 * scheduled right away. A recent link is never left out: it is pending until a batch maps it (or blocked, below). A
 * client that must know the head is current (a `legacy_import`, PR 5) waits for it.
 *
 * ## Liveness: what the witness would refuse is refused here first (core.ts, "Liveness")
 * - On append, with `config.kt`: a user generation's first link is checked by the witness's own rule
 *   (`ktAssertionRefusal`) at the LATEST time it can be published (`now + batchDelayMs + KT_ASSERTION_MARGIN_MS`),
 *   so an assertion must still be valid `batchDelayMs + 60 s` from now; a generation is at most
 *   `KT_LIMITS.linksPerGeneration` links and `updateBytes` (derived from the witness's `witnessMaxBodyBytes`); and,
 *   once `kt.submit` saw the witness's policy, what it would refuse (an issuer key it lacks, an `init` without an
 *   assertion it requires, a reset without quorum it does not take) is refused on append.
 * - In a batch: a step the witness would still refuse (an assertion expired at the epoch's time, a generation too
 *   large) is not mapped: the entity goes to `kt_blocked` (`kt.status` shows it) and the rest of the log moves on.
 * - The batch's own cost: `KT_BATCH_BUDGET` (documents read, writes, metered on these rows) stops it before the
 *   engine's limits; the SMT nodes it touches are read once and written once (a write-back cache). A batch that still
 *   fails is retried by the scheduler, and rescheduled by the next append after `STALE_SCHEDULE_MS` with half the
 *   budget each time (`shrink`), so it never repeats the same failing work forever.
 *
 * ## Cost per batch (PLAN §19; DO limits: 1 s CPU, 16k documents read, 8k rows written)
 * Per entity moved: the SMT path (`depth + 1` nodes, `depth` ≈ log2(entities): ~17 at 100k, shared nodes of the
 * batch written once) + 1 entry + 1 update record + the pending row; per epoch: 1 leaf + ~1 log node; per batch: the
 * log's row and one signature. About 22 rows and ~25 SHA-256 per entity at 100k entities: one EPOCH of 128 entities is
 * ~2.8k rows; a batch writes as many epochs as `KT_BATCH_BUDGET` lets it (measured in `test/node/kt-component.test.ts`).
 *
 * ## Serving
 * `kt.proof` (what a client verifies a head with: `verifyWithKt`), `kt.sth`, `kt.consistency` (gossip), and
 * `kt.submission` (what a witness admits; anyone may relay it). `kt.submit` is the action that relays it to the
 * install's witness (`config.kt.witnessUrl`, authenticated with the secret in `ctx.env[witnessSecretEnv]`), scheduled
 * after every batch and retried with backoff while the witness is behind; `kt.status` is what the operator watches
 * (the last relay, a policy mismatch, pending and blocked entities).
 */
import { componentBuilders, defineTable, v } from "@freecorps/ember-server";
import { hex, type Bytes } from "../crypto/bytes.ts";
import { cryptoFailed, isOwnErrorCode } from "../errors.ts";
import { generateSigningKeyPair, type SignatureSuite } from "../crypto/ed25519.ts";
import { signingKeyId, type ParsedLink, type SigchainName, type SignedLink, type UserEvent } from "../sigchain.ts";
import {
  consistencyBetween,
  KT_BATCH_BUDGET,
  KT_LIMITS,
  ktAssertionRefusal,
  ktByteLimits,
  ktLinkBytes,
  ktPolicyMismatch,
  ktWitnessPolicy,
  proofBundle,
  publishBatch,
  submissionFrom,
  type KtAdmissionPolicy,
  type KtChainSource,
  type KtHead,
  type KtLimits,
  type KtLogState,
  type KtLogStore,
  type KtStoredUpdate,
  type KtWitnessPolicy,
} from "./core.ts";
import { type KtLogLeaf, type SignedSth } from "./sth.ts";
import type { MapEntry, SmtNode, SmtStore } from "./smt.ts";
import { httpWitness, type KeyTransparencyWitness } from "./witness.ts";

// ------------------------------------------------------------------------------------------------ config

/** `config.kt` of the install (absent: Key Transparency off, no row written). */
export type KtConfig = {
  /** Debounce of a batch after an append (default 2000 ms). */
  batchDelayMs?: number;
  /** The log keys' suite (default `classic`; `pq-hybrid` for hybrid STH signatures). */
  suite?: SignatureSuite;
  /** The witness `kt.submit` relays batches to (`witnessHttpHandler`'s base URL; `https:`). */
  witnessUrl?: string;
  /**
   * The env var (`ctx.env`, a Worker secret) holding the secret `kt.submit` sends to the witness
   * (`authorization: Bearer <secret>`, checked by `witnessHttpHandler({ secret })`). Default `EMBER_KT_WITNESS_SECRET`.
   */
  witnessSecretEnv?: string;
  /** The witness's `maxBodyBytes` (default 32 MiB): the byte bounds of updates, epochs and submissions derive from it. */
  witnessMaxBodyBytes?: number;
  /**
   * Links per generation (default and ceiling 4096, the witness's `linksPerUpdate`): a longer generation is refused
   * on append (`E2eeBadRequest { what: "links" }`). Lower it to bound the witness's work per update.
   */
  linksPerGeneration?: number;
  /**
   * The identity providers whose assertions a user's `init` / `recovery_reset` must carry, by issuer (the public key
   * of the app's assertion signer, `issueIdpAssertion`). Set the same keys on the witness (`idpKeys`): `kt.submit`
   * compares. Without them a user `recovery_reset` is refused once `config.kt` is on (the witness requires one).
   */
  idpKeys?: Record<string, { suite: SignatureSuite; publicKey: Uint8Array }>;
  /** A user's `init` must carry an assertion too (default: true when `idpKeys` is set, as on the witness). */
  requireInitAssertion?: boolean;
};
const vSuite = v.union(v.literal("classic"), v.literal("pq-hybrid"));
export const vKtConfig = v.optional(
  v.object({
    batchDelayMs: v.optional(v.number()),
    suite: v.optional(vSuite),
    witnessUrl: v.optional(v.string()),
    witnessSecretEnv: v.optional(v.string()),
    witnessMaxBodyBytes: v.optional(v.number()),
    linksPerGeneration: v.optional(v.number()),
    idpKeys: v.optional(v.record(v.object({ suite: vSuite, publicKey: v.bytes() }))),
    requireInitAssertion: v.optional(v.boolean()),
  }),
);

const DEFAULT_BATCH_DELAY_MS = 2000;
/** A scheduled batch that has not run this long after it was DUE (`scheduledAt + batchDelayMs`) failed: rescheduled. */
const STALE_SCHEDULE_MS = 60_000;
/** On append, an assertion must still be valid this long after the batch is due (see the module comment). */
export const KT_ASSERTION_MARGIN_MS = 60_000;
/** The default env var of the relay's secret. */
export const KT_WITNESS_SECRET_ENV = "EMBER_KT_WITNESS_SECRET";
/** Backoff of the relay while the witness is behind (unreachable or refusing): 1 s doubling, at most 1 hour. */
const RELAY_BACKOFF_MS = (attempt: number) => Math.min(1000 * 2 ** Math.min(attempt, 12), 60 * 60_000);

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
    /** When the pending batch was scheduled: one stale past its due time (a batch that failed) is rescheduled. */
    scheduledAt: v.optional(v.number()),
    /** Batches rescheduled after failing in a row (each halves the next one's budget); 0 after a batch commits. */
    failures: v.optional(v.number()),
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
  /** Entities whose next step the witness would refuse (not mapped; the log moves on without them). */
  kt_blocked: defineTable({ logId: v.string(), chain: v.string(), entity: v.string(), chainGen: v.number(), seq: v.number(), reason: v.string(), at: v.number() }).index("by_entity", ["logId", "chain", "entity"]),
  /** Each generation's size so far (links, wire bytes): the bounds of what one update carries to the witness. */
  kt_gen: defineTable({ logId: v.string(), chain: v.string(), entity: v.string(), chainGen: v.number(), links: v.number(), bytes: v.number() }).index("by_gen", ["logId", "chain", "entity", "chainGen"]),
  /** The relay's last outcome per log (`kt.status`), the witness's policy it saw, the pending retry. */
  kt_relay: defineTable({
    logId: v.string(),
    at: v.number(),
    status: v.string(),
    code: v.optional(v.string()),
    reason: v.optional(v.string()),
    witnessSize: v.optional(v.number()),
    attempt: v.number(),
    retryAt: v.optional(v.number()),
    policy: v.optional(v.any()),
    mismatch: v.optional(v.string()),
  }).index("by_log", ["logId"]),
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
type RootConfig = { directoryMode?: "replicated" | "sharded"; orgResetWithoutQuorum?: { delayMs: number }; kt?: KtConfig };
type KtCtx = { db: unknown; now: number; component?: { config?: unknown }; scheduler?: { runAfter(ms: number, fn: string, args: unknown): unknown } };

const rootOf = (ctx: KtCtx): RootConfig => (ctx.component?.config as RootConfig | undefined) ?? {};
const configOf = (ctx: KtCtx): KtConfig | undefined => rootOf(ctx).kt;
const toEntry = (r: Record<string, unknown>): MapEntry => ({ chainGen: r.chainGen as number, latestSeq: r.latestSeq as number, latestSigchainHash: r.latestSigchainHash as Bytes, entryTimestamp: r.entryTimestamp as number, genTimestamp: r.genTimestamp as number });
const entryRow = (e: MapEntry) => ({ chainGen: e.chainGen, latestSeq: e.latestSeq, latestSigchainHash: e.latestSigchainHash, entryTimestamp: e.entryTimestamp, genTimestamp: e.genTimestamp });

/** The install's bounds (the byte bounds from the witness's body limit). */
export function ktLimitsOf(cfg: KtConfig | undefined): KtLimits {
  if (cfg?.witnessMaxBodyBytes === undefined && cfg?.linksPerGeneration === undefined) return KT_LIMITS;
  const links = cfg.linksPerGeneration;
  return {
    ...KT_LIMITS,
    ...(cfg.witnessMaxBodyBytes !== undefined ? ktByteLimits(cfg.witnessMaxBodyBytes) : {}),
    ...(links !== undefined && Number.isSafeInteger(links) && links >= 1 ? { linksPerGeneration: Math.min(links, KT_LIMITS.linksPerGeneration) } : {}),
  };
}
/** The install's admission policy (`ktAssertionRefusal`). */
const admissionOf = (cfg: KtConfig): KtAdmissionPolicy => ({ ...(cfg.idpKeys ? { idpKeys: cfg.idpKeys } : {}), ...(cfg.requireInitAssertion !== undefined ? { requireInitAssertion: cfg.requireInitAssertion } : {}) });
/**
 * The policy the install's witness must have (`ktPolicyMismatch` against its `GET /policy`). `orgResetWithoutQuorum`:
 * the valve is on (a `delayMs` of at least `E2EE_MIN_RESET_DELAY_MS`, 1 hour, as `component.ts` requires).
 */
export function ktInstallPolicy(root: RootConfig): KtWitnessPolicy {
  const valve = root.orgResetWithoutQuorum;
  return ktWitnessPolicy({
    directoryMode: root.directoryMode ?? "replicated",
    ...(root.kt?.idpKeys ? { idpKeys: root.kt.idpKeys } : {}),
    ...(root.kt?.requireInitAssertion !== undefined ? { requireInitAssertion: root.kt.requireInitAssertion } : {}),
    orgResetWithoutQuorum: valve !== undefined && Number.isSafeInteger(valve.delayMs) && valve.delayMs >= 60 * 60 * 1000,
  });
}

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
const relayRow = (db: LooseReader, logId: string) =>
  db
    .query("kt_relay")
    .withIndex("by_log", (q) => q.eq("logId", logId))
    .first();

/** Counts what goes through a db (documents read, writes): `KtLogStore.meter`. */
function metered<D extends LooseReader>(db: D, m: { reads: number; writes: number }): D {
  const wrapQuery = (q: LooseQuery): LooseQuery => ({
    withIndex: (n, f) => wrapQuery(q.withIndex(n, f)),
    order: (o) => wrapQuery(q.order(o)),
    first: () => {
      m.reads += 1;
      return q.first();
    },
    collect: () => {
      const r = q.collect();
      m.reads += Math.max(1, r.length);
      return r;
    },
    take: (n) => {
      const r = q.take(n);
      m.reads += Math.max(1, r.length);
      return r;
    },
  });
  const w = db as unknown as Partial<LooseDb>;
  const out: LooseDb = {
    query: (t) => wrapQuery(db.query(t)),
    insert: (t, d) => (m.writes++, w.insert!(t, d)),
    patch: (id, d) => (m.writes++, w.patch!(id, d)),
    replace: (id, d) => (m.writes++, w.replace!(id, d)),
    delete: (id) => (m.writes++, w.delete!(id)),
  };
  return out as unknown as D;
}

/** A chain row's wire size (body and signatures). */
const rowBytes = (r: Row): number => ktLinkBytes({ body: r.body as Bytes, sigs: r.sigs as Bytes[] });

/**
 * The log engine's store and chain source over the component's rows (`writable` null for queries). The SMT is
 * cached by path for the whole call: a node is read at most once and, when changed, written once (`flush`).
 */
function rowsOf(db0: LooseReader, logId: string, writable: boolean, ctx: KtCtx): KtLogStore & KtChainSource & { link(chainGen: number, entity: string, seq: number): SignedLink | null } {
  const m = { reads: 0, writes: 0 };
  const db = metered(db0, m);
  const w = () => {
    if (!writable) throw cryptoFailed("internal");
    return db as unknown as LooseDb;
  };
  // Path → the row's id (null: no row; undefined: never read) and the node; dirty ones are written by `flush`.
  const cache = new Map<string, { id: string | null | undefined; node: SmtNode | null; dirty: boolean }>();
  const readPath = (path: string) =>
    db
      .query("kt_smt")
      .withIndex("by_path", (q) => q.eq("logId", logId).eq("path", path))
      .first();
  const smt: SmtStore & { flush(): void } = {
    get(path) {
      const c = cache.get(path);
      if (c) return c.node;
      const r = readPath(path);
      const node: SmtNode | null = !r ? null : r.kind === "leaf" ? { kind: "leaf", hash: r.hash as Bytes, key: r.key as Bytes, valueHash: r.valueHash as Bytes } : { kind: "node", hash: r.hash as Bytes };
      cache.set(path, { id: r ? r._id : null, node, dirty: false });
      return node;
    },
    put(path, node: SmtNode) {
      w();
      const c = cache.get(path);
      if (c) {
        if (!c.dirty) m.writes++;
        c.node = node;
        c.dirty = true;
        return;
      }
      // A path never read (below the old terminal): its row is looked up once, when flushed.
      m.writes++;
      m.reads++;
      cache.set(path, { id: undefined, node, dirty: true });
    },
    flush() {
      for (const [path, c] of cache) {
        if (!c.dirty || !c.node) continue;
        const n = c.node;
        const doc = n.kind === "leaf" ? { logId, path, kind: "leaf", hash: n.hash, key: n.key, valueHash: n.valueHash } : { logId, path, kind: "node", hash: n.hash };
        const id = c.id === undefined ? (db0.query("kt_smt").withIndex("by_path", (q) => q.eq("logId", logId).eq("path", path)).first()?._id ?? null) : c.id;
        const raw = db0 as unknown as LooseDb;
        if (id) raw.replace(id, doc);
        else c.id = raw.insert("kt_smt", doc);
        c.dirty = false;
      }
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
  const genRow = (chain: SigchainName, entity: string, chainGen: number) =>
    db
      .query("kt_gen")
      .withIndex("by_gen", (q) => q.eq("logId", logId).eq("chain", chain).eq("entity", entity).eq("chainGen", chainGen))
      .first();
  /** A head with the generation's bytes up to it: exact from `kt_gen` at its head, else estimated from the row. */
  const head = (chain: SigchainName, entity: string, r: Row | null, atHead: boolean): KtHead | null => {
    if (!r) return null;
    const seq = r.seq as number;
    let bytes = seq === 1 ? rowBytes(r) : seq * rowBytes(r);
    if (atHead && seq > 1) {
      const g = genRow(chain, entity, r.chainGen as number);
      if (g && (g.links as number) === seq) bytes = g.bytes as number;
    }
    return { chainGen: r.chainGen as number, seq, hash: r.hash as Bytes, bytes };
  };
  const entryIds = new Map<string, string | null>();
  const entryKey = (chain: string, entity: string) => `${chain}\u0000${entity}`;
  return {
    smt,
    meter: () => ({ ...m }),
    flush: () => smt.flush(),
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
      entryIds.set(entryKey(chain, entity), r ? r._id : null);
      return r ? toEntry(r) : null;
    },
    putEntry(chain, entity, e) {
      const k = entryKey(chain, entity);
      const known = entryIds.get(k);
      const id =
        known !== undefined
          ? known
          : (db
              .query("kt_entries")
              .withIndex("by_entity", (q) => q.eq("logId", logId).eq("chain", chain).eq("entity", entity))
              .first()?._id ?? null);
      if (id) w().patch(id, entryRow(e));
      else entryIds.set(k, w().insert("kt_entries", { logId, chain, entity, ...entryRow(e) }));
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
    head: (chain, entity) => head(chain, entity, chainRow(entity), true),
    genHead: (chain, entity, chainGen) => head(chain, entity, chainRow(entity, chainGen), true),
    linkHead: (chain, entity, chainGen, seq) => head(chain, entity, chainRow(entity, chainGen, seq), false),
    links: (_chain, entity, chainGen, toSeq): SignedLink[] =>
      db
        .query(table)
        .withIndex("by_pos", (q) => q.eq(key, entity).eq("chainGen", chainGen).gte("seq", 1).lte("seq", toSeq))
        .order("asc")
        .collect()
        .map((r) => ({ body: r.body as Bytes, sigs: r.sigs as Bytes[] })),
    link: (chainGen, entity, seq) => {
      const r = chainRow(entity, chainGen, seq);
      return r ? { body: r.body as Bytes, sigs: r.sigs as Bytes[] } : null;
    },
  };
}

// ------------------------------------------------------------------------------------------ the append hooks

/** The witness's policy as `kt.submit` last saw it for this log (null: not seen yet). */
function seenPolicy(db: LooseReader, logId: string): KtWitnessPolicy | null {
  const p = relayRow(db, logId)?.policy;
  return typeof p === "object" && p !== null ? (p as KtWitnessPolicy) : null;
}

/**
 * The server's check of a user generation's first link (`init` / `recovery_reset`) with `config.kt`: the witness's
 * own rule (`ktAssertionRefusal`) at the latest time the link can be published (`now + batchDelayMs +
 * KT_ASSERTION_MARGIN_MS`), and, once `kt.submit` saw the witness's policy, its stricter parts (an `init` assertion
 * it requires; an issuer key it must hold too). True when refused. A no-op without `config.kt`.
 */
export function ktAssertionRefused(ctx: KtCtx, link: ParsedLink, logId?: string): boolean {
  const cfg = configOf(ctx);
  if (!cfg || link.chain !== "user" || link.seq !== 1) return false;
  const e = link.event as UserEvent;
  if (e.type !== "recovery_reset" && e.type !== "init") return false;
  const seen = logId ? seenPolicy(ctx.db as LooseReader, logId) : null;
  const policy = admissionOf(cfg);
  if (seen?.requireInitAssertion === true) policy.requireInitAssertion = true;
  const at = ctx.now + (cfg.batchDelayMs ?? DEFAULT_BATCH_DELAY_MS) + KT_ASSERTION_MARGIN_MS;
  if (ktAssertionRefusal(e, { entity: link.entity, chainGen: link.chainGen }, policy, at) !== null) return true;
  // The witness must hold the issuer's key too (same keyId), or it would refuse the epoch.
  const a = e.assertion;
  if (seen && a && cfg.idpKeys?.[a.issuer]) return seen.idpKeyIds?.[a.issuer] !== hex(signingKeyId(cfg.idpKeys[a.issuer]!));
  return false;
}

/**
 * With `config.kt`, an org `recovery_reset` WITHOUT its quorum (the `orgResetWithoutQuorum` valve) is refused when
 * the witness `kt.submit` reached does not take one (`orgResetWithoutQuorum: false` in its policy): it would refuse
 * that epoch forever. Unknown (not relayed yet): allowed, the README's pairing applies.
 */
export function ktValveRefused(ctx: KtCtx, logId: string): boolean {
  if (!configOf(ctx)) return false;
  const seen = seenPolicy(ctx.db as LooseReader, logId);
  return seen !== null && seen.orgResetWithoutQuorum !== true;
}

const PUBLISH = "kt:publish";
const SUBMIT = "kt:submit";
const RELAYED = "kt:relayed";

/**
 * Called by every chain append of the component (same transaction, after the insert: a refusal aborts it): checks
 * the generation's bounds (`links`: more links than `linksPerGeneration`; `size`: an update over `updateBytes`),
 * records them, marks the entity pending and schedules a batch if none is. Returns the refusal, or null. A no-op
 * unless the install sets `config.kt`. 2–3 rows the first time an entity is pending in a batch window.
 */
export function ktOnAppend(ctx: KtCtx, logId: string, chain: SigchainName, entity: string, link?: ParsedLink): "links" | "size" | null {
  const cfg = configOf(ctx);
  if (!cfg) return null;
  const db = ctx.db as LooseDb;
  if (link) {
    const limits = ktLimitsOf(cfg);
    if (link.seq > limits.linksPerGeneration) return "links";
    const wire = ktLinkBytes(link);
    const gen = (g: number) =>
      db
        .query("kt_gen")
        .withIndex("by_gen", (q) => q.eq("logId", logId).eq("chain", chain).eq("entity", entity).eq("chainGen", g))
        .first();
    const g = gen(link.chainGen);
    // Exact when every link of the generation went through here; else (KT turned on later) estimated.
    const before = link.seq === 1 ? 0 : g && (g.links as number) === link.seq - 1 ? (g.bytes as number) : (link.seq - 1) * wire;
    const bytes = before + wire;
    let carried = bytes;
    if (link.seq === 1 && link.chainGen > 1) {
      const p = gen(link.chainGen - 1);
      const replaces = (link.event as { replaces?: { seq: number } }).replaces;
      carried += p ? (p.bytes as number) : (replaces?.seq ?? 1) * wire;
    }
    if (carried > limits.updateBytes) return "size";
    if (g) db.patch(g._id, { links: link.seq, bytes });
    else db.insert("kt_gen", { logId, chain, entity, chainGen: link.chainGen, links: link.seq, bytes });
  }
  const p = db
    .query("kt_pending")
    .withIndex("by_entity", (q) => q.eq("logId", logId).eq("chain", chain).eq("entity", entity))
    .first();
  if (!p) db.insert("kt_pending", { logId, chain, entity });
  const r = logRow(db, logId);
  const delay = cfg.batchDelayMs ?? DEFAULT_BATCH_DELAY_MS;
  // Due at `scheduledAt + delay`; still not run `STALE_SCHEDULE_MS` after that: it failed, schedule it again, smaller.
  if (r?.scheduled === true && ctx.now - ((r.scheduledAt as number | undefined) ?? 0) < delay + STALE_SCHEDULE_MS) return null;
  const failures = r?.scheduled === true ? ((r.failures as number | undefined) ?? 0) + 1 : 0;
  if (r) db.patch(r._id, { scheduled: true, scheduledAt: ctx.now, failures });
  else db.insert("kt_log", { logId, treeSize: 0, timestamp: 0, scheduled: true, scheduledAt: ctx.now, failures: 0 });
  ctx.scheduler?.runAfter(delay, PUBLISH, { logId, ...(failures > 0 ? { shrink: failures } : {}) });
  return null;
}

// ------------------------------------------------------------------------------------------------ functions

const { query, mutation, action } = componentBuilders();
const anyValue = v.any();

/** Pending rows a batch reads (it maps what its budget allows; the rest stays pending). */
const PENDING_PER_BATCH = 512;

/** What `kt.submit` reports to `kt.relayed`. */
type RelayOutcome = { status: "ok" | "backlog" | "unavailable" | "refused" | "config"; code?: string; reason?: string; witnessSize?: number; policy?: KtWitnessPolicy; mismatch?: string };

/** The `kt.*` functions of `e2eeComponent`. */
export const ktFunctions = {
  /**
   * Runs one batch for `logId` in this shard (scheduled by the append hook; also callable to publish now). Returns the
   * epochs published, the entities it left pending, those it blocked, and whether more are pending (then another
   * batch is already scheduled). `shrink`: the budget is halved that many times (a rescheduled failed batch).
   */
  publish: mutation({
    args: { logId: v.string(), shrink: v.optional(v.number()) },
    returns: v.object({ epochs: v.number(), pending: v.number(), blocked: v.number(), more: v.boolean(), treeSize: v.number() }),
    handler: (ctx, a) => {
      const c = ctx as unknown as KtCtx;
      const db = c.db as LooseDb;
      const cfg = configOf(c);
      const store = rowsOf(db, a.logId, true, c);
      const pendingRows = db
        .query("kt_pending")
        .withIndex("by_entity", (q) => q.eq("logId", a.logId))
        .take(PENDING_PER_BATCH);
      const shrink = Math.min(Math.max(0, Math.floor(a.shrink ?? 0)), 10);
      const budget = { reads: Math.max(200, Math.floor(KT_BATCH_BUDGET.reads / 2 ** shrink) - pendingRows.length), writes: Math.max(100, Math.floor(KT_BATCH_BUDGET.writes / 2 ** shrink) - pendingRows.length) };
      const res = publishBatch(
        store,
        store,
        a.logId,
        pendingRows.map((r) => ({ chain: r.chain as SigchainName, entity: r.entity as string })),
        c.now,
        { limits: ktLimitsOf(cfg), budget, ...(cfg ? { admission: admissionOf(cfg) } : {}), link: (_chain, entity, chainGen, seq) => store.link(chainGen, entity, seq) },
      );
      const key = (chain: unknown, entity: unknown) => `${chain as string}\u0000${entity as string}`;
      const still = new Set(res.pending.map((p) => key(p.chain, p.entity)));
      // Rows this batch read and finished (mapped up to the head, nothing to map, or blocked) are done; the others,
      // and every row it did not read, stay pending.
      for (const r of pendingRows) if (!still.has(key(r.chain, r.entity))) db.delete(r._id);
      for (const b of res.blocked) {
        const prev = db
          .query("kt_blocked")
          .withIndex("by_entity", (q) => q.eq("logId", a.logId).eq("chain", b.chain).eq("entity", b.entity))
          .first();
        const doc = { logId: a.logId, chain: b.chain, entity: b.entity, chainGen: b.chainGen, seq: b.seq, reason: b.reason, at: c.now };
        if (prev) db.replace(prev._id, doc);
        else db.insert("kt_blocked", doc);
      }
      const more =
        db
          .query("kt_pending")
          .withIndex("by_entity", (q) => q.eq("logId", a.logId))
          .first() !== null;
      const row = logRow(db, a.logId);
      if (row) db.patch(row._id, { scheduled: more, scheduledAt: c.now, failures: 0 });
      if (more) c.scheduler?.runAfter(0, PUBLISH, { logId: a.logId });
      if (res.epochs > 0 && cfg?.witnessUrl) c.scheduler?.runAfter(0, SUBMIT, { logId: a.logId });
      return { epochs: res.epochs, pending: res.pending.length, blocked: res.blocked.length, more, treeSize: res.state?.treeSize ?? 0 };
    },
  }),
  /** The log's latest STH (null before the first batch). */
  sth: query({
    args: { logId: v.string() },
    returns: anyValue,
    handler: (ctx, a) => rowsOf((ctx as unknown as KtCtx).db as LooseReader, a.logId, false, ctx as unknown as KtCtx).state()?.sth ?? null,
  }),
  /**
   * What a client verifies an entity's head with (`verifyWithKt`): the latest STH, its last leaf and inclusion proof,
   * the entity's map proof and entry, and the consistency proof from `fromSize` (the client's pinned size).
   */
  proof: query({
    args: { logId: v.string(), chain: v.union(v.literal("user"), v.literal("org")), entity: v.string(), fromSize: v.optional(v.number()) },
    returns: anyValue,
    handler: (ctx, a) => proofBundle(rowsOf((ctx as unknown as KtCtx).db as LooseReader, a.logId, false, ctx as unknown as KtCtx), a.chain, a.entity, a.fromSize),
  }),
  /** A consistency proof between two sizes (gossip between clients holding different STHs). */
  consistency: query({
    args: { logId: v.string(), from: v.number(), to: v.number() },
    returns: v.array(v.bytes()),
    handler: (ctx, a) => consistencyBetween(rowsOf((ctx as unknown as KtCtx).db as LooseReader, a.logId, false, ctx as unknown as KtCtx), a.from, a.to),
  }),
  /** What a witness admits from `fromSize` (its `highestSth.treeSize`), bounded (`KtLimits`): relay it as is. */
  submission: query({
    args: { logId: v.string(), fromSize: v.number() },
    returns: anyValue,
    handler: (ctx, a) => {
      const c = ctx as unknown as KtCtx;
      const store = rowsOf(c.db as LooseReader, a.logId, false, c);
      return submissionFrom(store, store, a.logId, a.fromSize, ktLimitsOf(configOf(c)));
    },
  }),
  /**
   * What the operator watches per log: the last relay (status, the witness's refusal code and reason, the witness's
   * size, a policy mismatch with the install), pending entities (counted up to 1000) and blocked ones (first 100).
   */
  status: query({
    args: { logId: v.string() },
    returns: anyValue,
    handler: (ctx, a) => {
      const db = (ctx as unknown as KtCtx).db as LooseReader;
      const r = relayRow(db, a.logId);
      const relay = r ? { at: r.at, status: r.status, code: r.code, reason: r.reason, witnessSize: r.witnessSize, attempt: r.attempt, retryAt: r.retryAt, mismatch: r.mismatch } : null;
      const pending = db.query("kt_pending").withIndex("by_entity", (q) => q.eq("logId", a.logId)).take(1000).length;
      const blocked = db
        .query("kt_blocked")
        .withIndex("by_entity", (q) => q.eq("logId", a.logId))
        .take(100)
        .map((b) => ({ chain: b.chain, entity: b.entity, chainGen: b.chainGen, seq: b.seq, reason: b.reason, at: b.at }));
      return { treeSize: (logRow(db, a.logId)?.treeSize as number | undefined) ?? 0, relay, pending, blocked };
    },
  }),
  /**
   * Records a relay's outcome (`kt.submit` calls it) and keeps the relay going: a backlog continues right away; a
   * witness that is unreachable or refusing is retried with backoff (`RELAY_BACKOFF_MS`, one retry chain per log),
   * whether or not anything is appended meanwhile.
   */
  relayed: mutation({
    args: { logId: v.string(), attempt: v.number(), outcome: v.any() },
    returns: v.null(),
    handler: (ctx, a) => {
      const c = ctx as unknown as KtCtx;
      const db = c.db as LooseDb;
      const o = a.outcome as RelayOutcome;
      const r = relayRow(db, a.logId);
      let retryAt = r?.retryAt as number | undefined;
      let attempt = 0;
      if (o.status === "backlog") c.scheduler?.runAfter(0, SUBMIT, { logId: a.logId });
      else if (o.status === "unavailable" || o.status === "refused") {
        attempt = a.attempt + 1;
        if (retryAt === undefined || retryAt <= c.now) {
          const delay = RELAY_BACKOFF_MS(a.attempt);
          retryAt = c.now + delay;
          c.scheduler?.runAfter(delay, SUBMIT, { logId: a.logId, attempt });
        }
      } else retryAt = undefined;
      const doc = {
        logId: a.logId,
        at: c.now,
        status: o.status,
        attempt,
        ...(o.code ? { code: o.code } : {}),
        ...(o.reason ? { reason: o.reason } : {}),
        ...(o.witnessSize !== undefined ? { witnessSize: o.witnessSize } : {}),
        ...(retryAt !== undefined ? { retryAt } : {}),
        // The witness's policy, kept once seen (the append gates read it).
        ...(o.policy ? { policy: o.policy } : r?.policy ? { policy: r.policy } : {}),
        ...(o.mismatch ? { mismatch: o.mismatch } : {}),
      };
      if (r) db.replace(r._id, doc);
      else db.insert("kt_relay", doc);
      return null;
    },
  }),
  /**
   * Relays the log's pending epochs to the install's witness (`config.kt.witnessUrl`, with the secret in
   * `ctx.env[witnessSecretEnv]`): compares the witness's policy with the install's, reads its `highestSth`, then
   * submits from there until caught up or no progress. Scheduled after every batch and retried by `kt.relayed`.
   * Returns the witness's tree size, or null when the witness is unreachable or refused (`kt.status` says why: the
   * code and reason, never a secret).
   */
  submit: action({
    args: { logId: v.string(), attempt: v.optional(v.number()) },
    returns: v.nullable(v.number()),
    handler: async (ctx, a) => {
      const c = ctx as unknown as { component?: { config?: unknown }; env?: Record<string, unknown>; runQuery(fn: string, args: unknown): Promise<unknown>; runMutation(fn: string, args: unknown): Promise<unknown> };
      const root = (c.component?.config as RootConfig | undefined) ?? {};
      const cfg = root.kt;
      const url = cfg?.witnessUrl;
      if (!cfg || !url) return null;
      const secret = c.env?.[cfg.witnessSecretEnv ?? KT_WITNESS_SECRET_ENV];
      let outcome: RelayOutcome = { status: "unavailable" };
      let w: KeyTransparencyWitness | undefined;
      try {
        w = httpWitness(url, typeof secret === "string" && secret.length > 0 ? { headers: { authorization: `Bearer ${secret}` } } : {});
      } catch {
        outcome = { status: "config", reason: "url" };
      }
      if (w) {
        let size = 0;
        let seen: { policy?: KtWitnessPolicy; mismatch?: string } = {};
        try {
          if (w.policy) {
            // Best effort: a witness without `/policy` is compared by its refusals only.
            const policy = await w.policy().catch(() => undefined);
            const mismatch = policy ? ktPolicyMismatch(ktInstallPolicy(root), policy) : null;
            seen = { ...(policy ? { policy } : {}), ...(mismatch ? { mismatch } : {}) };
          }
          const mismatch = seen.mismatch;
          size = (await w.highest(a.logId))?.treeSize ?? 0;
          outcome = { status: "backlog", witnessSize: size, ...seen };
          for (let i = 0; i < 64; i++) {
            const sub = (await c.runQuery("kt:submission", { logId: a.logId, fromSize: size })) as Parameters<KeyTransparencyWitness["submit"]>[0] | null;
            if (!sub) {
              outcome = { status: mismatch ? "config" : "ok", witnessSize: size, ...seen };
              break;
            }
            const next = (await w.submit(sub)).treeSize;
            // No progress (the witness already had it, or answered an older head): stop, the retry decides.
            if (next <= size) {
              outcome = { status: "refused", code: "KtWitnessRequired", reason: "stale", witnessSize: next, ...seen };
              break;
            }
            size = next;
            outcome = { status: "backlog", witnessSize: size, ...seen };
          }
        } catch (x) {
          const code = (["KtSplitViewDetected", "KtSupersededKeyError", "KtUnauthenticatedHeadError", "KtWitnessRequired"] as const).find((k) => isOwnErrorCode(x, k));
          const reason = code ? (x as { data?: { reason?: string } }).data?.reason : undefined;
          outcome = code && !(code === "KtWitnessRequired" && reason === "unavailable") ? { status: "refused", code, ...(reason ? { reason } : {}), witnessSize: size, ...seen } : { status: "unavailable", witnessSize: size, ...seen };
        }
      }
      await c.runMutation(RELAYED, { logId: a.logId, attempt: a.attempt ?? 0, outcome });
      return outcome.status === "ok" || outcome.status === "backlog" || outcome.status === "config" ? (outcome.witnessSize ?? null) : null;
    },
  }),
};
