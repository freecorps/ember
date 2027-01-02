// The bucketed shard catalog's directory Durable Objects (#218, docs/design/catalog.md §2, §2.1, §3, §4.5): a bucket
// `_dir:<b>` keeps the catalog rows of the shards that hash to it, and the root `_dir:root` keeps the sticky layout
// record and the occupancy (which buckets hold which groups). Both are `Shard` instances (C1, no new DO class): the
// Shard decides the role at boot (`directoryRoleAtBoot`) and hands its directory RPCs to the classes below, which use
// the object's SQLite directly. A directory DO never creates an app engine, runs DDL of the app or the runtime, takes a
// bookmark or runs a migration (I9). Slice 1 ships this core with no caller: nothing in a `global` environment reaches
// it (`_dir:` names are invalid shard names, `isValidShardName`).
//
// Refusals are answers, not exceptions (`DirRefusal`): they cross RPC intact. `DirectoryMismatch` is the internal
// refusal of catalog §4.1 (W13): a caller that cannot recover maps it to `Unavailable` with `reason: "protocol"`.

import { bucketOf, compareCodePoints, DIR_MAX_BUCKETS, DIR_PROTOCOL, DocSetHash, isDirBuckets, isDirIncarnation, negotiateDirProtocol, parseDirGen, parseDirLayout, REPLICATED_SOURCE, sameDirLayout, wellFormed, type DirGen, type DirLayout, type DirLayoutRecord } from "@freecorps/ember-server";
import { canEnableCatalog, catalogClaim, creationJournal, ordinaryCatalogWrite, type CatalogScope, type CreationAck, type CreationJournal, type LegacyProbe } from "@freecorps/ember-server";
import { canonicalId, DIR_MARKER } from "./directory-identity.ts";
import { catalogInventoryRows, catalogRecords, insertCatalogCopies } from "./range-catalog.ts";
import { catalogPermit } from "./range-enrollment.ts";
import { GUARD_READ, guarded, isSavedHalfway, type GuardedStorage, type SavedHalfway } from "@freecorps/ember-server/turn-guard";
import { isValidShardName } from "./config.ts";
import { alarmTime } from "./alarm-time.ts";
import { Admission, shedRecord, watchFire, watchStart, watchTouch, WATCH_PERIOD_MS, type AdmitClass, type ShedRow } from "./directory-recovery.ts";

/** The root's instance name, each bucket's (`b` decimal, unpadded), and each index bucket's (docs/design/routing.md §3.2). */
export const DIR_ROOT = "_dir:root";
export { canonicalId, DIR_MARKER };
export const dirName = (b: number): string => `_dir:${b}`;
const GIDX = "_dir:gidx:";
/** The namespaces of catalog §3; slice 1 serves `shards` (the catalog) and records occupancy for any of them. */
export const DIR_NAMESPACES: ReadonlySet<string> = new Set(["shards", "gidx", "proj"]);
const SHARDS = "shards";
/** Largest page a bucket answers, and the largest import batch it takes in one call. */
export const DIR_PAGE_MAX = 1000;
export const DIR_IMPORT_MAX = 2000;

declare const __EMBER_DIR_TEST__: boolean | undefined;

/**
 * The catalog's test flag (catalog §13, W24): a Vitest build-time constant (`define` in this package's
 * vitest.config.ts, folded to `false` in `dist/`), never a Worker var or secret. Since slice 6b′ it holds only the
 * test knobs of `dirTest` (the layout and generation secrets as the shared test env cannot carry them, the clock,
 * failures): bucket support itself is the runtime's own (`DIR_PROTOCOL`, and package.json's `ember.directoryProtocol`
 * marker, II4), on in every build.
 */
export const DIR_TEST_FLAG: boolean = typeof __EMBER_DIR_TEST__ === "boolean" && __EMBER_DIR_TEST__;

/**
 * @internal Tests only, read only under `DIR_TEST_FLAG`: the layout secret as a Worker would carry it (the test pool
 * shares one env), the copy's batch and per-call RPC cap, lowered so a test reaches them, and failed registration and
 * restore record calls (slice 4a1).
 */
export const dirTest: {
  layout?: string | undefined;
  copyBatch?: number | undefined;
  copyRpcs?: number | undefined;
  /** The next `failRegister` registration attempts fail before their RPC (a bucket that cannot be reached, §5). */
  failRegister?: number | undefined;
  /** Registration attempts made (one per pass of §4.2's path), counted while `failRegister` is set. */
  registerAttempts?: number | undefined;
  /** The next `failRestoreRecord` `restorePrepared` calls fail (a root that cannot be reached, §4.6). */
  failRestoreRecord?: number | undefined;
  /** The next `hangFence` report fences a shard sends never answer (a hung bucket, review A m5). */
  hangFence?: number | undefined;
  /** A pre-restore fence attempt's deadline in place of `FENCE_ATTEMPT_MS`. */
  fenceAttemptMs?: number | undefined;
  /** A registration attempt's deadline in place of `GATE_ATTEMPT_MS` (a hung RPC, §5). */
  attemptMs?: number | undefined;
  /**
   * A registration attempt's deadline fired by the test in place of the timer (`attemptMs`, `GATE_ATTEMPT_MS`): called
   * once per attempt, after the attempt is sent; the attempt fails when the promise it returns rejects. A test then
   * orders an attempt's deadline against a late ack step by step, with no wall-clock wait.
   */
  attemptDeadline?: (() => Promise<never>) | undefined;
  /** The legacy table's deletion batch in place of `DELETE_BATCH` (§9.2). */
  deleteBatch?: number | undefined;
  /** When set, `global:main.registerShard` records each call it receives (its shard and options). */
  registerShardCalls?: Array<{ shard: string; opts: { resync?: boolean; dir?: { registeredAt: number } } }> | undefined;
  /** `EMBER_DIR_GEN` as a Worker would carry it (slice 6a′; the pool shares one env). */
  gen?: string | undefined;
  /** The directory's clock and jitter in place of `Date.now()` and `Math.random()` (slice 6a′: tests drive time). */
  now?: (() => number) | undefined;
  random?: (() => number) | undefined;
  /** The next `failBucket` registrations a bucket admits fail inside its code (DD9: a call that reached it). */
  failBucket?: number | undefined;
  /** The root's boot-check registry read in place of D1's (slice 6b′: a slow, hung or failed read, §4.5 rule 2). */
  registryRead?: (() => Promise<Record<string, unknown> | null>) | undefined;
  /** That read's timeout in place of `ROOT_REGISTRY_TIMEOUT_MS`. */
  registryTimeoutMs?: number | undefined;
  /** The next `failFence` `dirReportFence` calls a shard makes fail before their RPC (slice 7a′1: an unreachable bucket). */
  failFence?: number | undefined;
  /** The next `failReport` `dirReport` calls a shard makes fail before their RPC (slice 7a′1). */
  failReport?: number | undefined;
  /** Runs once a shard's `dirReport` answered, before the shard handles it (slice 7a′1: a race driven step by step). */
  reportAnswered?: ((shard: string) => Promise<void> | void) | undefined;
  /**
   * When set, each bucket boot appends `_dir:<b> held` or `_dir:<b> empty` (whether it holds a pair), before its
   * re-assertion starts: the boots a test ties each `_dir.reassert` point to (#218 slice 8, D-87: one per boot).
   */
  bucketBoots?: string[] | undefined;
} = {};

/** The directory's clock (slice 6a′): `dirTest.now` under the test flag, else `Date.now()`. */
export const dirNow = (): number => (DIR_TEST_FLAG && dirTest.now ? dirTest.now() : Date.now());
/** The directory's jitter source: `dirTest.random` under the test flag, else `Math.random()`. */
export const dirRandom = (): number => (DIR_TEST_FLAG && dirTest.random ? dirTest.random() : Math.random());

/** `EMBER_DIR_GEN` (catalog §4.3, slice 6a′): null without the secret, or unreadable (generation 0). */
export function dirGenOf(env: object): DirGen | null {
  const p = parseDirGen((DIR_TEST_FLAG ? dirTest.gen : undefined) ?? (env as { EMBER_DIR_GEN?: unknown }).EMBER_DIR_GEN);
  return p && "gen" in p ? p.gen : null;
}

/** A page of `global:main`'s legacy catalog (`shardDirectory`, `legacyPage`): the `global` layout's catalog. */
export interface LegacyDirectoryPage {
  shards: Array<{ shard: string; kind: string; key: string; registeredAt: number }>;
  next: string | null;
}

/** The layout a runtime knows from its secret (catalog §4.2): null without a secret, or malformed. */
export function dirLayoutOf(env: object): DirLayout | null {
  const p = parseDirLayout((DIR_TEST_FLAG ? dirTest.layout : undefined) ?? (env as { EMBER_DIR_LAYOUT?: unknown }).EMBER_DIR_LAYOUT);
  return p && "layout" in p ? p.layout : null;
}

export type DirRole = { kind: "bucket"; b: number } | { kind: "gidx"; b: number } | { kind: "root" };
/** A directory role's object name (`_dir:<b>`, `_dir:gidx:<b>`, `_dir:root`), for ids and labels such as the metrics' `shard`; never a stub. */
export const dirRoleName = (role: DirRole): string => (role.kind === "root" ? DIR_ROOT : role.kind === "gidx" ? `${GIDX}${role.b}` : dirName(role.b));
/** The same in a message. */
export const dirRoleText = (role: DirRole): string => (role.kind === "root" ? "the directory root" : `${role.kind === "gidx" ? "index " : ""}bucket ${role.b}`);
/**
 * `DirectoryClosed`: a bucket refuses a registration while the root says `closed` (`migrate`'s pause, catalog §9.1
 * step 3). Retryable: the shard's gate holds its first commits and tries again; it never forwards on it.
 */
export type DirRefusalCode = "DirectoryMismatch" | "DirectoryRole" | "DirectoryClosed" | "DirectoryBusy";
/**
 * A directory RPC's refusal: nothing changed. `DirectoryBusy` (slice 6a′): the bucket's admission control shed the
 * call (§2, V16), retryable after `retryAfterMs`.
 */
export interface DirRefusal {
  ok: false;
  code: DirRefusalCode;
  reason: string;
  message: string;
  retryAfterMs?: number;
}
export type DirAnswer<T> = ({ ok: true } & T) | DirRefusal;

export const refuse = (code: DirRefusalCode, reason: string, message: string): DirRefusal => ({ ok: false, code, reason, message });

/** Whether `b` can be a bucket of some layout: an integer in 0..DIR_MAX_BUCKETS-1. */
export const isBucketNumber = (b: unknown): b is number => Number.isInteger(b) && (b as number) >= 0 && (b as number) < DIR_MAX_BUCKETS;

/** The bucket `<prefix><b>` names (`b` decimal, unpadded, below DIR_MAX_BUCKETS), else null. */
function bucketIn(v: string | undefined, prefix: string, kind: "bucket" | "gidx" = "bucket"): DirRole | null {
  const m = v === undefined || !v.startsWith(prefix) ? null : /^(0|[1-9]\d{0,3})$/.exec(v.slice(prefix.length));
  const b = m ? Number(m[1]) : NaN;
  return isBucketNumber(b) ? { kind, b } : null;
}

/** The role a `_dir:` name gives (`_dir:root`, `_dir:<b>` and `_dir:gidx:<b>` with `b` decimal, unpadded and below 4096), else null. */
export function dirRoleOfName(name: string | undefined): DirRole | null {
  return name === DIR_ROOT ? { kind: "root" } : (bucketIn(name, "_dir:") ?? bucketIn(name, GIDX, "gidx"));
}

/** `dir_role` as persisted (`bucket:<b>`, `gidx:<b>` or `root`). */
const roleText = (r: DirRole): string => (r.kind === "root" ? "root" : `${r.kind}:${r.b}`);
function roleOfText(v: string | undefined): DirRole | null {
  return v === "root" ? { kind: "root" } : (bucketIn(v, "bucket:") ?? bucketIn(v, "gidx:", "gidx"));
}

export const sameRole = (a: DirRole, b: DirRole): boolean => a.kind === b.kind && (a.kind === "root" || a.b === (b as { b: number }).b);

/**
 * The role decided at boot (catalog §2.1), from the stored `_ember_rt_meta` (null: none) and `ctx.id.name`:
 * 1. the marker → the persisted `dir_role` (a marker without a valid one throws: nothing may run there; but
 *    an index bucket's name decides, and it starts empty);
 * 2. no runtime tables and a `_dir:` name → that role (a bucket persists it at once, an empty root on its first
 *    deciding call, Y1);
 * 3. no name and empty storage → `"deferred"`: the first call says which role it is;
 * 4. otherwise null: an app shard, today's boot.
 * An index bucket's name decides also over an app shard's tables, which an older runtime makes in the empty object
 * (docs/design/routing.md §3.2): the caller looks at what they hold (`indexBucketState`).
 */
export function directoryRoleAtBoot(stored: Map<string, string> | null, name: string | undefined): { role: DirRole; persisted: boolean } | "deferred" | null {
  if (stored?.get("rt_schema") === DIR_MARKER) {
    const role = roleOfText(stored.get("dir_role"));
    if (role) return { role, persisted: true };
    // An index bucket can start empty, and does (`indexBucketState`); what a catalog bucket holds nobody can send again.
    const own = dirRoleOfName(name);
    if (own?.kind === "gidx") return { role: own, persisted: false };
    throw new Error(`ember: directory object with an unreadable dir_role (${String(stored.get("dir_role"))})`);
  }
  const role = dirRoleOfName(name);
  if (stored?.has("rt_schema") && role?.kind !== "gidx") return null;
  if (role) return { role, persisted: false };
  return name === undefined && stored === null ? "deferred" : null;
}

const META_DDL = "CREATE TABLE IF NOT EXISTS _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT";

const BUCKET_DDL = [
  // The catalog row (§2): one per shard, `WITHOUT ROWID`, ordered by (kind, key) = SQLite BINARY over UTF-8.
  `CREATE TABLE IF NOT EXISTS _ember_dir_shards (kind TEXT NOT NULL, key TEXT NOT NULL, registered_at INTEGER NOT NULL,
    gen INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL, malformed INTEGER NOT NULL DEFAULT 0, schema_id INTEGER,
    db_size INTEGER, last_write INTEGER, reported_at INTEGER, report_epoch INTEGER, report_seq INTEGER,
    PRIMARY KEY (kind, key)) WITHOUT ROWID`,
  "CREATE INDEX IF NOT EXISTS _ember_dir_shards_size ON _ember_dir_shards (db_size DESC, kind, key)",
  "CREATE TABLE IF NOT EXISTS _ember_dir_schemas (id INTEGER PRIMARY KEY, version TEXT NOT NULL UNIQUE)",
  // Counters (F13), moved in the transaction of every registration and import (reports: slice 7a1).
  "CREATE TABLE IF NOT EXISTS _ember_dir_stats (kind TEXT PRIMARY KEY, shards INTEGER NOT NULL, bytes INTEGER NOT NULL, newest INTEGER) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS _ember_dir_schema_counts (kind TEXT NOT NULL, schema_id INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (kind, schema_id)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS _ember_dir_gen_counts (gen INTEGER PRIMARY KEY, n INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS _ember_dir_origin_counts (origin TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID",
  // Groups held (§2, V7): the (namespace, group) pairs whose occupancy the root acknowledged.
  "CREATE TABLE IF NOT EXISTS _ember_dir_kinds (ns TEXT NOT NULL, grp TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (ns, grp)) WITHOUT ROWID",
];
/**
 * The shed record per generation (§4.3, m10, CR3, DD1; slice 6a′): created at every bucket boot (a bucket of an
 * earlier slice has none), written only after a bump.
 */
const SHED_DDL = "CREATE TABLE IF NOT EXISTS _ember_dir_shed (gen INTEGER PRIMARY KEY, n INTEGER NOT NULL, last_at INTEGER NOT NULL, watch TEXT NOT NULL, watch_at INTEGER NOT NULL, started_at INTEGER NOT NULL)";
const ROOT_DDL = ["CREATE TABLE IF NOT EXISTS _ember_dir_occupancy (ns TEXT NOT NULL, grp TEXT NOT NULL, bucket INTEGER NOT NULL, PRIMARY KEY (ns, grp, bucket)) WITHOUT ROWID"];
/** The kinds whose registry sentinel the root still owes (catalog §7.3, K12); created on first use (a root before 4b2′ has none). */
const SENTINELS_DDL = "CREATE TABLE IF NOT EXISTS _ember_dir_sentinels (kind TEXT PRIMARY KEY, tries INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID";
/**
 * The losses the root holds (catalog §4.4, slice 5a′): the registry's, mirrored, or its own without a registry. Created
 * with the first loss (meta `loss_since` says it exists), so a root that never had one reads only its meta (I9).
 */
const LOSSES_DDL =
  "CREATE TABLE IF NOT EXISTS _ember_dir_losses (loss INTEGER PRIMARY KEY, cause TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, scope TEXT NOT NULL, gen INTEGER, at INTEGER NOT NULL, deployed_at INTEGER, ack_fast INTEGER NOT NULL DEFAULT 0)";
/**
 * The occupancy rebuilds the root owes (§4.5 "Rebuild, only after a loss", slice 6a′): one per recorded `bump`-kind
 * loss, `next` the index of the next scope bucket to read. Created with the first one (meta `rebuild_owed`).
 */
const REBUILDS_DDL = "CREATE TABLE IF NOT EXISTS _ember_dir_rebuilds (loss INTEGER PRIMARY KEY, scope TEXT NOT NULL, next INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0)";
/** One alarm invocation's bucket calls for the rebuild (EE18): ≥ 18 of Free's 50 subrequests stay for the registry. */
export const REBUILD_CALLS_MAX = 32;
/** A rebuild whose bucket call failed retries after this. */
const REBUILD_RETRY_MS = 60_000;

/** A loss's cause (§4.4): `flip:<incarnation>` (`legacy`), `bump:<g>`, `root-reset:<id>`, `root-reset-evidence:<id>` (`bump`). */
const LOSS_CAUSE = /^(flip|bump|root-reset|root-reset-evidence):[\w.:-]{1,100}$/;
/** Loss rows an admin read returns, newest first (a directory records a handful over its life). */
const LOSS_ROWS_MAX = 100;

/** A loss as the root holds it (catalog §4.4). */
export interface DirLoss {
  loss: number;
  cause: string;
  kind: "legacy" | "bump";
  /** `all`, or the bucket numbers in ascending order, comma-separated. */
  scope: string;
  /** A `bump`'s generation; null for `legacy`. */
  gen: number | null;
  /** When it was recorded (ms; the registry's D1-stamped time when the registry allocated it). */
  at: number;
  deployedAt: number | null;
  /** Its acknowledgement skipped the `2W` wait (BB5); false unless an ack said so. */
  ackFast: boolean;
  /** A `bump`-kind loss's occupancy rebuild finished (slice 6a′; root-reset losses from 6b′). */
  rebuilt?: boolean;
  /** A root-reset loss (6b′): rule 4's conservative loss (M3), and its refinement (Y5, Z3). */
  conservative?: boolean;
  refined?: "new" | "reset" | null;
}

/** The loss counters and rows (§4.4): the directory is lossy while `since > acked`. */
export interface DirLossFacts {
  since: number;
  acked: number;
  rows: DirLoss[];
  /** Root-reset loss references the root decided and the allocator has not numbered yet (§4.5): the directory is lossy. */
  pending?: string[];
}

/** `POST /shards/losses`'s body (§4.4, §15 row 36): one loss record, or one ack. */
export type DirLossesArgs = { record: { loss?: number; cause: string; kind: string; scope: string; gen?: number | null; at?: number; deployedAt?: number | null } } | { ack: { loss: number; fast?: boolean } };

/** D1's clock in ms (catalog §4.1, W2): every registry time the directory writes is stamped by D1, never by a DO. */
const D1_NOW_MS = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

/** The registry's sentinel row of a kind (catalog §7.3): its key has spaces, so the name fails `isValidShardName`. */
export const SENTINEL_KEY = "_ember catalog moved, upgrade the ember CLI";

/** The D1 binding the root writes sentinels through (`EMBER_REGISTRY`), with the environment's names. */
export interface SentinelSink {
  db: { prepare(sql: string): { bind(...v: unknown[]): { run(): Promise<unknown> } } } | undefined;
  project: string;
  env: string;
}

type Row = Record<string, SqlStorageValue>;

/** The SQLite of a directory DO, with its `_ember_rt_meta`. */
export abstract class DirectoryObject {
  /** A transaction of it is saved whole or not at all (docs/design/partial-writes.md §4). */
  readonly db: GuardedStorage<SqlStorage>;
  /** The object in a log line or an error. */
  readonly title: string;
  constructor(
    private readonly storage: DurableObjectStorage,
    readonly role: DirRole,
    protected persisted: boolean,
  ) {
    this.title = role.kind === "root" ? "the shard catalog's directory root" : role.kind === "gidx" ? dirRoleText(role) : `the shard catalog's bucket ${role.b}`;
    this.db = guarded(storage, this.title);
  }

  /** The alarm at `at` (default: at once), in the transaction that makes its work: neither is saved without the other. */
  protected arm(at = 0): void {
    this.armedAt = alarmTime(at);
    void this.storage.setAlarm(this.armedAt);
  }
  private armedAt: number | null = null;

  /** When `arm` was last called since the last take (null: it was not): the alarm's own end must not postpone it. */
  takeArmed(): number | null {
    const at = this.armedAt;
    this.armedAt = null;
    return at;
  }

  protected rows(sql: string, ...args: SqlStorageValue[]): Row[] {
    return this.db.sql.exec(sql, ...args).toArray();
  }
  protected meta(k: string): string | null {
    const v = this.rows("SELECT v FROM _ember_rt_meta WHERE k = ?", k)[0]?.v;
    return typeof v === "string" ? v : null;
  }
  protected setMeta(k: string, v: string): void {
    this.db.sql.exec("INSERT INTO _ember_rt_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, v);
  }
  protected record(): DirLayoutRecord | null {
    const v = this.meta("dir_layout");
    return v ? (JSON.parse(v) as DirLayoutRecord) : null;
  }

  /**
   * A caller's protocol and layout (catalog §4.1, I3), checked also for a call with no row to route: a bucket outside the
   * caller's layout holds nothing of it. The common protocol must be at or above the floor; the answer carries the
   * bucket's own (`DIR_PROTOCOL`), and the caller uses the lower one.
   */
  protected refuseArgs(a: DirLayoutArgs, b: number): DirRefusal | null {
    const who = dirRoleText(this.role);
    if (negotiateDirProtocol(a.p) === null) return refuse("DirectoryMismatch", "protocol", `${who} serves directory protocols ${DIR_PROTOCOL} and above its floor, not ${String(a.p)}`);
    if (!isDirBuckets(a.n) || !isDirIncarnation(a.incarnation)) return refuse("DirectoryMismatch", "layout", "a directory call needs a valid n and incarnation");
    if (b >= a.n) return refuse("DirectoryMismatch", "bucket", `${who} is not a bucket of a layout with n = ${a.n}`);
    return null;
  }
  /** The caller's layout against the one this object holds, if any. */
  protected refuseLayout(a: DirLayoutArgs): DirRefusal | null {
    const mine = this.record();
    if (!mine || sameDirLayout(mine, { layout: "buckets", n: a.n, incarnation: a.incarnation })) return null;
    return refuse("DirectoryMismatch", "layout", `${dirRoleText(this.role)} holds n = ${mine.n}, incarnation ${mine.incarnation}; the caller sent n = ${a.n}, incarnation ${a.incarnation}`);
  }

  /** The first transaction (§2.1): the marker, `dir_role`, then the role's tables (and `extra`, the root's identity). */
  protected firstTransaction(ddl: readonly string[], extra?: () => void): void {
    if (this.persisted) return;
    this.db.transaction(() => {
      this.db.sql.exec(META_DDL);
      this.setMeta("rt_schema", DIR_MARKER);
      this.setMeta("dir_role", roleText(this.role));
      for (const s of ddl) this.db.sql.exec(s);
      extra?.();
    });
    this.persisted = true;
  }
}

// ------------------------------------------------------------------------------------------------ bucket

/** A catalog row as a bucket answers it. */
export interface DirShardRow {
  shard: string;
  kind: string;
  key: string;
  registeredAt: number;
  gen: number;
  origin: "shard" | "legacy";
  malformed: boolean;
  /** With `report` (`fields=report`): the row's last applied report; null where none was applied. */
  schemaVersion?: string | null;
  dbSize?: number | null;
  lastWrite?: number | null;
  reportedAt?: number | null;
}

/** A row's report fields as `fields=report` answers them (catalog §6.2), null for each the row never received. */
export type DirReportFields = Required<Pick<DirShardRow, "schemaVersion" | "dbSize" | "lastWrite" | "reportedAt">>;

/** The largest report fields a bucket accepts: a schema version is a 64-char hex hash (§2). */
const REPORT_VERSION_MAX = 128;
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** Whether `r` is a report a bucket can store, with its pair (catalog §7.1). */
export function validReport(r: unknown): r is DirReportData & { epoch: number; seq: number } {
  if (!r || typeof r !== "object") return false;
  const x = r as Record<string, unknown>;
  return (
    isCount(x.epoch) &&
    isCount(x.seq) &&
    isCount(x.dbSize) &&
    (x.lastWrite === null || isCount(x.lastWrite)) &&
    (x.schemaVersion === null || (typeof x.schemaVersion === "string" && x.schemaVersion.length > 0 && x.schemaVersion.length <= REPORT_VERSION_MAX))
  );
}

/**
 * The registry table the buckets' aggregates go to (catalog §7.1, §7.4): the CLI creates it with the registry; a bucket
 * runs this only when its upsert finds no such table (like `SHARDS_TABLE_DDL`, metrics.ts).
 */
export const SHARD_BUCKETS_DDL =
  "CREATE TABLE IF NOT EXISTS shard_buckets (project TEXT NOT NULL, env TEXT NOT NULL, incarnation TEXT NOT NULL, bucket INTEGER NOT NULL, stats TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (project, env, incarnation, bucket))";
/** A bucket whose counters changed writes its `shard_buckets` row this long after (catalog §7.1: ≤ 1 h, so ≤ N rows per hour). */
export const AGG_DELAY_MS = 3_600_000;
/** A failed aggregates write retries after this. */
const AGG_RETRY_MS = 5 * 60_000;

/** A `shard_buckets.stats` blob (catalog §7.1, DD11): the bucket's counters, by kind, and its per-schema counts. */
export interface DirBucketStats {
  v: 1;
  /**
   * The bucket's snapshot counter (`agg_seq`, persisted, never reset, a wipe included): the upsert replaces a row only
   * with a higher one, so a write that lands late never overwrites a newer blob (review A m3).
   */
  seq: number;
  /** The insert-only totals over the bucket's kinds (`ember shards directory reregister`'s W reads `shards`, 6a-10). */
  shards: number;
  bytes: number;
  kinds: Record<string, { shards: number; bytes: number; newest: number | null }>;
  /** Rows of each kind on each schema version (`_ember_dir_schema_counts`, CR1): the dashboard's health sums these. */
  schemas: Record<string, Record<string, number>>;
}

/**
 * The migration state of an adopted record (catalog §9.1): `closed` between `migrate`'s `start` and its `open`, while
 * buckets refuse registrations; `open` otherwise (a root that never stored a state is `open`).
 */
export type DirState = "closed" | "open";

/** The root's `dirOccupy` answer. `state` is absent from a root before #218 slice 4b2′, which is `open`. */
export type DirOccupied = DirAnswer<{ adopted: true; p: number; record: DirLayoutRecord; dirDoId: string; state?: DirState } | { adopted: false; p: number; dirDoId: string }>;
/** How a bucket reaches the root (the Shard passes `rootStub(env).dirOccupy`). */
export type OccupyCall = (a: DirOccupyArgs) => Promise<DirOccupied>;

export interface DirLayoutArgs {
  /** The target bucket (a deferred boot checks it against its id, §2.1). */
  b: number;
  /** The caller's highest directory protocol. */
  p: number;
  n: number;
  incarnation: string;
}
export interface DirRegisterArgs extends DirLayoutArgs {
  shard: string;
  /** The directory generation the caller saw (§4.3): the secret's, or the one `global:main` returned. */
  gen?: number;
  /** `global:main`'s forward of a shard that does not know the layout (§4.2); informational. */
  forward?: boolean;
  /** A re-registration sent while the shard's earlier one failed (`dir_rereg_fail ≥ 1`, CR3): counted like a shed. */
  late?: boolean;
  /**
   * Sent by a registered shard re-registering (`dir_registered` or `catalog_registered` set), never by the gate's first
   * registration: a re-registration even when the bucket lost its row, the population a bump exists to recover
   * (review A B2 on #367). Test flag only.
   */
  rereg?: boolean;
  /**
   * The report the registration carries (catalog §7.1, V15): applied by the rule of `dirReport`, its answer in the
   * registration's (`DirRegistered.report`). Never sent by a reserved shard (rule 2).
   */
  report?: DirReportArgs["report"] & { epoch: number; seq: number };
}
/** A shard's report (catalog §7.1): what its catalog row carries for the readers (`fields=report`) and the counters. */
export interface DirReportData {
  schemaVersion: string | null;
  dbSize: number;
  lastWrite: number | null;
}
/**
 * `dirReport` (catalog §7.1, CR8, DD13): ordered by the shard's `(dir_report_epoch, dir_report_seq)`, compared
 * lexicographically with the row's `(report_epoch, report_seq)` (NULL reads as 0, EE18).
 */
export interface DirReportArgs extends DirLayoutArgs {
  shard: string;
  epoch: number;
  seq: number;
  report: DirReportData;
}
/**
 * A report's answer (§7.1): applied, echoing the report's own pair (FF1); refused, with the row's pair (rule 3); or
 * `unknown`: the bucket holds no row for the shard, which registers again with the report attached (V15).
 */
export type DirReportAnswer = { applied: true; epoch: number; seq: number } | { applied: false; epoch: number; seq: number } | { unknown: true };
export interface DirImportArgs extends DirLayoutArgs {
  rows: Array<{ shard: string; registeredAt: number }>;
}
export interface DirPageArgs extends DirLayoutArgs {
  ns: string;
  /** The range: a kind, for the `shards` namespace (ignored with `all`). */
  range: string;
  /** Every kind the bucket holds, ordered by full shard name (`kinds=all`, catalog §6.1); `after` is then a shard name. */
  all?: boolean;
  /** The order key to start after (a key of that kind, or a full shard name with `all`), exclusive. */
  after?: string | null;
  limit?: number;
  /** Each row with its last applied report (`fields=report`, catalog §6.2; slice 7a′1). */
  report?: boolean;
}

/** The `{ registeredAt, gen, p, layout }` of catalog §5. */
export interface DirRegistered {
  registeredAt: number;
  gen: number;
  p: number;
  layout: DirLayoutRecord;
  /** The answer to the report the registration carried (V15), when it carried one. */
  report?: { applied: boolean; epoch: number; seq: number };
}

/** `global:main`'s forward of a registration (§4.2): the bucket's ack, which the shard persists. */
export type ForwardAck = Pick<DirRegistered, "registeredAt" | "gen" | "layout">;

/** The root's acknowledgment of a pair: the record it adopted, its identity and the migration state. */
interface Occupied {
  record: DirLayoutRecord;
  dirDoId: string;
  state: DirState;
}

/** How often a bucket that holds `closed` asks the root again (catalog §9.1 step 3): at most once per second. */
export const DIR_CLOSED_REASK_MS = 1000;

/** A bucket's `dirSum` (catalog §9.1 step 6): `DocSetHash` over its rows, and the registrations it refused while closed. */
export interface DirSum {
  count: number;
  sum: string;
  held: number;
  /** The kinds whose `shards` group the bucket holds (the verify checks each against the root's occupancy, #351 m1). */
  kinds: string[];
}

/** A bucket's answer to `GET /shards/buckets` (§6.2, DD9, EE9; slice 6a′). */
export interface DirBucketStatus {
  b: number;
  /** Catalog rows, and those at or above the generation the bucket's secret carries, and those still `origin = legacy`. */
  rows: number;
  atGen: { gen: number; rows: number };
  legacy: number;
  /** The bucket's database size (bytes): its share of the 70% alert is `bytes / (0.7 × 10 GB)`. */
  bytes: number;
  shed: ShedRow[];
  /** Transactions of the bucket found saved halfway (docs/design/partial-writes.md §4). Absent: none. */
  savedHalfway?: SavedHalfway;
}

type RangeDeployment = Omit<CatalogScope, "storage">;
const rangeConflict = () => refuse("DirectoryMismatch", "range-identity", "The catalog cannot confirm ordinary ownership of this shard");

export class DirBucket extends DirectoryObject {
  // Local rollout data, never an RPC argument. No range reads on ordinary deployments.
  private readonly rangeKinds?: ReadonlyMap<string, RangeDeployment>;
  /** Single flight per (ns, grp) (V8): the root's first contact in flight, or done, for this instance. */
  private readonly occupying = new Map<string, Promise<DirOccupied>>();
  /** Admission control (§2, V16; slice 6a′). */
  private readonly admission = new Admission();
  /** When this instance last heard `closed` from the root (0: never): a refusal before +1 s asks nothing (§9.1). */
  private closedAt = 0;
  /** The aggregates' write time a change just set (`agg_due`), for the Shard to arm the alarm (`takeAggArm`). */
  private aggArm: number | null = null;

  constructor(
    storage: DurableObjectStorage,
    role: { kind: "bucket"; b: number },
    persisted: boolean,
    private readonly callRoot: OccupyCall,
    deployments?: readonly RangeDeployment[],
  ) {
    super(storage, role, persisted);
    if (deployments?.length) {
      const kinds = new Map<string, RangeDeployment>();
      for (const d of deployments) {
        if (d.bucket !== role.b || kinds.has(d.kind)) throw new Error("Invalid range catalog deployment");
        kinds.set(d.kind, { ...d });
      }
      this.rangeKinds = kinds;
    }
    // A bucket is persisted before anything else runs (§2.1): its first transaction runs at boot.
    this.firstTransaction(BUCKET_DDL);
    this.db.sql.exec(SHED_DDL);
  }

  /** Admission (V16) of a call that is neither a registration nor an import: reads and fences are counted, never shed. */
  private admitted(cls: AdmitClass): void {
    this.admission.admit(cls, dirNow(), 0);
  }

  // ---------------------------------------------------------------- the shed record and the availability watch (§4.3)

  private shedRows(where = "", ...args: SqlStorageValue[]): ShedRow[] {
    return this.rows(`SELECT gen, n, last_at, watch, watch_at, started_at FROM _ember_dir_shed ${where} ORDER BY gen`, ...args).map((r) => ({
      gen: Number(r.gen),
      n: Number(r.n),
      lastAt: Number(r.last_at),
      watch: r.watch === "stopped" ? "stopped" : "running",
      watchAt: Number(r.watch_at),
      startedAt: Number(r.started_at),
    }));
  }

  private putShed(r: ShedRow): void {
    this.db.sql.exec(
      "INSERT INTO _ember_dir_shed (gen, n, last_at, watch, watch_at, started_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (gen) DO UPDATE SET n = excluded.n, last_at = excluded.last_at, watch = excluded.watch, watch_at = excluded.watch_at, started_at = excluded.started_at",
      r.gen, r.n, r.lastAt, r.watch, r.watchAt, r.startedAt,
    );
  }

  /** Every running watch's gap check (a boot or a call, DD1): `last_at = now` when the bucket did not run for 120 s. */
  private touchWatches(now: number): void {
    for (const r of this.shedRows("WHERE watch = 'running'")) {
      const t = watchTouch(r, now);
      if (t !== r) this.putShed(t);
    }
  }

  /** When the watch's alarm should fire (null: no watch runs). */
  private watchAlarmAt(now: number): number | null {
    return this.rows("SELECT 1 FROM _ember_dir_shed WHERE watch = 'running' LIMIT 1").length ? now + WATCH_PERIOD_MS : null;
  }

  /** A shed, `late` or failed re-registration of `gen` (m10, CR3, DD9): the record, one write. */
  private recordShed(gen: number, now: number): void {
    this.putShed(shedRecord(this.shedRows("WHERE gen = ?", gen)[0] ?? null, gen, now));
  }

  /**
   * At boot (DD1): `need` is the generation the bucket's secret carries. A generation it holds no row for starts its
   * watch, and so does the first boot carrying it after a boot that did not (a rollback and its undo: the generation
   * each boot carried is persisted, `dir_boot_gen`); running watches get their gap check. Returns when the watch's
   * alarm should fire (null: none runs). Nothing before a bump (`need` 0, no row).
   */
  bootWatch(need: number, now: number): number | null {
    const prev = Number(this.meta("dir_boot_gen") ?? "0");
    if (need < 1 && prev < 1 && !this.rows("SELECT 1 FROM _ember_dir_shed LIMIT 1").length) return null;
    this.db.transaction(() => {
      this.touchWatches(now);
      const r = need >= 1 ? (this.shedRows("WHERE gen = ?", need)[0] ?? null) : null;
      if (need >= 1 && (r === null || prev < need)) this.putShed(watchStart(r, need, now));
      if (String(need) !== this.meta("dir_boot_gen")) this.setMeta("dir_boot_gen", String(need));
    });
    return this.watchAlarmAt(now);
  }

  /** The watch's alarm firing (DD1, EE10): each running watch's gap check, then its stop check. Returns the next firing. */
  fireWatch(now: number, wMs: number): number | null {
    // No transaction (this runs every minute while a watch does): each generation's row stands alone, and a firing that
    // stopped between two of them runs again.
    for (const r of this.shedRows("WHERE watch = 'running'")) this.putShed(watchFire(r, now, wMs));
    return this.watchAlarmAt(now);
  }

  /**
   * `GET /shards/buckets` (§6.2, DD9, EE9): this bucket's counts and shed records. Not read-only: each generation of
   * `gens` (the unacknowledged bumps whose scope holds this bucket) with no row starts its watch, and with `t0` (the
   * progress read of `ack-loss`) a stopped watch that started before `t0` restarts. `need`: the generation the
   * bucket's secret carries. Returns the status and when the watch's alarm should fire.
   */
  status(a: { gens: readonly number[]; t0: number | null; need: number }, now: number): { status: DirBucketStatus; alarmAt: number | null } {
    this.db.transaction(() => {
      this.touchWatches(now);
      for (const g of a.gens) {
        const r = this.shedRows("WHERE gen = ?", g)[0] ?? null;
        if (r === null || (a.t0 !== null && r.watch === "stopped" && r.startedAt < a.t0)) this.putShed(watchStart(r, g, now));
      }
    });
    const count = (sql: string, ...v: SqlStorageValue[]) => Number(this.rows(sql, ...v)[0]?.n ?? 0);
    return {
      status: {
        b: this.b,
        rows: count("SELECT COALESCE(SUM(n), 0) AS n FROM _ember_dir_origin_counts"),
        atGen: { gen: a.need, rows: count("SELECT COALESCE(SUM(n), 0) AS n FROM _ember_dir_gen_counts WHERE gen >= ?", a.need) },
        legacy: count("SELECT COALESCE(SUM(n), 0) AS n FROM _ember_dir_origin_counts WHERE origin = 'legacy'"),
        bytes: this.db.sql.databaseSize,
        shed: this.shedRows(),
        ...(this.db.savedHalfway ? { savedHalfway: this.db.savedHalfway } : {}),
      },
      alarmAt: this.watchAlarmAt(now),
    };
  }

  get b(): number {
    return (this.role as { b: number }).b;
  }

  /** Protocol, route and layout checks shared by the writes and the page (catalog §4.1, I3). */
  private check(a: DirLayoutArgs, shards: readonly string[]): DirRefusal | null {
    const bad = this.refuseArgs(a, this.b);
    if (bad) return bad;
    for (const s of shards) {
      if (typeof s !== "string" || !isValidShardName(s)) return refuse("DirectoryMismatch", "shard", `not a shard name: ${JSON.stringify(s)}`);
      // `global:main` is never in the catalog (`list("global")` answers it without one; today's registerInDirectory refuses it too).
      if (s === REPLICATED_SOURCE) return refuse("DirectoryMismatch", "shard", `${REPLICATED_SOURCE} is not registered in the catalog`);
      if (bucketOf(s, a.n) !== this.b) return refuse("DirectoryMismatch", "route", `${s} belongs to bucket ${bucketOf(s, a.n)} at n = ${a.n}, not ${this.b}`);
    }
    return this.refuseLayout(a);
  }

  /**
   * Makes sure `(ns, grp)` is in the root's occupancy before a row of it is committed (§4.5): the pair is held (null),
   * or this awaits the one `dirOccupy` in flight for it (single flight, V8; a failed call clears it and the next write
   * retries) and returns the root's acknowledgment. It writes nothing: the caller adopts the acknowledged record and
   * the root's `dir_do_id` in the transaction that commits its rows, once every group succeeded (`commitOccupied`), so
   * a call that fails writes nothing (the root's occupancy is insert-only, so a retry may repeat a call that succeeded).
   * The bucket is the root's caller: it sends its own highest protocol, whatever its own caller negotiated, so one call
   * serves every caller of the pair.
   */
  private async occupy(ns: string, grp: string, layout: { n: number; incarnation: string }): Promise<DirRefusal | Occupied | null> {
    if (this.rows("SELECT 1 FROM _ember_dir_kinds WHERE ns = ? AND grp = ?", ns, grp).length) return null;
    // The caller's layout goes with the call, so the root refuses another layout before it records any occupancy; it is
    // part of the key (callers that agree share one call, V8; only a misconfigured caller makes its own).
    const key = `${ns}\u0000${grp}\u0000${layout.n}\u0000${layout.incarnation}`;
    let call = this.occupying.get(key);
    if (!call) {
      const rootDoId = this.meta("root_do_id");
      call = this.callRoot({ p: DIR_PROTOCOL, b: this.b, pairs: [[ns, grp]], layout: { n: layout.n, incarnation: layout.incarnation }, ...(rootDoId ? { rootDoId } : {}) });
      this.occupying.set(key, call);
      call.then(
        (ans) => {
          // A `closed` answer is not kept: the pair's next write asks again (at most once per second, `closedRefusal`).
          if (!ans.ok || !ans.adopted || ans.state === "closed") this.occupying.delete(key);
        },
        () => this.occupying.delete(key),
      );
    }
    const ans = await call;
    // The root's refusal goes on as this bucket's own object, never as the RPC result itself: that carries the RPC
    // layer's disposer (a non-enumerable Symbol.dispose), and an RPC answer returned with one keeps this object's request
    // open until its caller disposes or collects the answer, so the bucket could neither be evicted nor hibernate.
    if (!ans.ok) return refuse(ans.code, ans.reason, ans.message);
    if (!ans.adopted) return refuse("DirectoryMismatch", "not-adopted", "the directory root has adopted no layout");
    if (negotiateDirProtocol(ans.p) === null) return refuse("DirectoryMismatch", "protocol", `the directory root answered protocol ${String(ans.p)}, below this bucket's floor`);
    return { record: ans.record, dirDoId: ans.dirDoId, state: ans.state === "closed" ? "closed" : "open" };
  }

  /**
   * Occupies every group of `kinds`. Every acknowledgment must name one record, the stored one if any and the caller's
   * (re-checked after the awaits, since a concurrent call may have adopted a record meanwhile). Writes nothing.
   */
  private async occupyAll(a: DirLayoutArgs, kinds: Iterable<string>): Promise<DirRefusal | Occupied[]> {
    const answers = await Promise.all([...new Set(kinds)].map((k) => this.occupy(SHARDS, k, a)));
    const acks: Occupied[] = [];
    for (const r of answers) {
      if (r === null) continue;
      if ("ok" in r) return r;
      acks.push(r);
    }
    const bad = this.check(a, []);
    if (bad) return bad;
    const mine = this.record();
    for (const ack of acks) {
      if (mine && !sameDirLayout(mine, ack.record)) return refuse("DirectoryMismatch", "layout", `bucket ${this.b} holds n = ${mine.n}, incarnation ${mine.incarnation}, the root answered another layout`);
      if (!sameDirLayout(ack.record, { layout: "buckets", n: a.n, incarnation: a.incarnation })) return refuse("DirectoryMismatch", "layout", `the directory root holds n = ${ack.record.n}, incarnation ${ack.record.incarnation}; the caller sent n = ${a.n}, incarnation ${a.incarnation}`);
    }
    return acks;
  }

  /**
   * Inside the commit's transaction: adopts the acknowledged record (sticky), remembers the root's `dir_do_id`, and the
   * migration state it answered (`dir_state = closed`, deleted once `open`), which `register` reads for held groups.
   */
  private commitOccupied(acks: readonly Occupied[]): void {
    for (const ack of acks) {
      if (!this.record()) this.setMeta("dir_layout", JSON.stringify({ layout: "buckets", n: ack.record.n, incarnation: ack.record.incarnation }));
      if (this.meta("root_do_id") !== ack.dirDoId) this.setMeta("root_do_id", ack.dirDoId);
      this.noteState(ack.state);
    }
  }

  private noteState(state: DirState): void {
    if (state === "closed") {
      this.closedAt = Date.now();
      if (this.meta("dir_state") !== "closed") this.setMeta("dir_state", "closed");
    } else if (this.meta("dir_state") !== null) this.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'dir_state'");
  }

  /**
   * The pause of catalog §9.1 step 3 (≈ 30 lines): while the root says `closed`, a registration is refused
   * (`DirectoryClosed`, retryable) and counted (`dir_held`). A bucket learns the state from `dirOccupy`'s answers; one
   * that holds `closed` asks the root again at most once per second (an empty `dirOccupy`), so `open` reaches it at the
   * next registration after it. Null: registrations are open.
   */
  private async closedRefusal(acks: readonly Occupied[], a: DirLayoutArgs, count = true): Promise<DirRefusal | null> {
    let closed = acks.some((x) => x.state === "closed");
    if (closed) this.db.transaction(() => this.noteState("closed"));
    else if (!acks.length && this.meta("dir_state") === "closed") {
      closed = true;
      if (Date.now() - this.closedAt >= DIR_CLOSED_REASK_MS) {
        // At most once per second whatever the answer; one the bucket cannot read (an unreachable root, another layout,
        // no record) keeps the stored `closed`: the registration is refused as retryable, as it was before the re-ask.
        this.closedAt = Date.now();
        const ans = await this.callRoot({ p: DIR_PROTOCOL, b: this.b, pairs: [], layout: { n: a.n, incarnation: a.incarnation } }).catch(() => null);
        if (ans?.ok && ans.adopted && sameDirLayout(ans.record, { layout: "buckets", n: a.n, incarnation: a.incarnation })) {
          // This recheck has no occupancy ack for the final transaction.
          // A replacement root cannot reopen an enrolled bucket on the old pin.
          closed = ans.state === "closed" || (!!this.rangeKinds && ans.dirDoId !== this.meta("root_do_id"));
          this.db.transaction(() => this.noteState(closed ? "closed" : "open"));
        }
      }
    }
    return closed ? this.held(count) : null;
  }

  /**
   * A call refused while closed. A registration is counted (`dir_held`: what `migrate` reports as the registrations held
   * during the pause, §9.1 step 8); a report fence is not (review A m7: rule 2a repairs it after the pause).
   */
  private held(count = true): DirRefusal {
    if (count) this.setMeta("dir_held", String(Number(this.meta("dir_held") ?? "0") + 1));
    return refuse("DirectoryClosed", "closed", `bucket ${this.b}: the shard catalog is migrating (registrations are paused until \`ember shards directory migrate\` opens them); retry`);
  }

  /**
   * `migrate --abort` (catalog §9.1 "Abort", #351 B1/M2): once the root holds no layout, the bucket drops everything an
   * aborted copy wrote (its rows, counters, held groups and adopted record), so a re-run starts from empty buckets and
   * may take another n and incarnation. Refused while the root holds a layout, or when a row came from a registration
   * (a bucketed environment whose root lost its storage, §4.5: never this path). Idempotent.
   */
  async wipe(): Promise<DirAnswer<{ wiped: number }>> {
    if (this.rangeKinds) return rangeConflict();
    const ans = await this.callRoot({ p: DIR_PROTOCOL, b: this.b, pairs: [] }).catch(() => null);
    if (!ans?.ok || ans.adopted) return refuse("DirectoryMismatch", "adopted", `bucket ${this.b}: the directory root ${ans?.ok ? "holds a layout" : "could not be read"}: abort the root first`);
    if (Number(this.rows("SELECT n FROM _ember_dir_origin_counts WHERE origin = 'shard'")[0]?.n ?? 0) > 0) return refuse("DirectoryMismatch", "registered", `bucket ${this.b} holds registered shards: it is not an aborted migration's`);
    const wiped = Number(this.rows("SELECT COUNT(*) AS n FROM _ember_dir_shards")[0]?.n ?? 0);
    this.db.transaction(() => {
      for (const t of ["_ember_dir_shards", "_ember_dir_schemas", "_ember_dir_stats", "_ember_dir_schema_counts", "_ember_dir_gen_counts", "_ember_dir_origin_counts", "_ember_dir_kinds"]) this.db.sql.exec(`DELETE FROM ${t}`);
      this.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k IN ('dir_layout', 'dir_state', 'root_do_id', 'dir_held', 'agg_due', 'agg_dirty')");
    });
    this.occupying.clear();
    this.closedAt = 0;
    return { ok: true, wiped };
  }

  /** `count(table, key) += d`, the row deleted when it reaches 0 (the counters hold only values some row has). */
  private bump(table: "_ember_dir_gen_counts" | "_ember_dir_origin_counts", col: "gen" | "origin", v: SqlStorageValue, d: number): void {
    this.db.sql.exec(`INSERT INTO ${table} (${col}, n) VALUES (?, ?) ON CONFLICT (${col}) DO UPDATE SET n = n + excluded.n`, v, d);
    if (d < 0) this.db.sql.exec(`DELETE FROM ${table} WHERE ${col} = ? AND n <= 0`, v);
  }

  /**
   * The `MIN` upsert of catalog §5 with its counters, inside the caller's transaction. A registration (`origin =
   * shard`) raises `gen` and sets `origin = shard`; an import (`origin = legacy`, the copy) never overwrites a row's
   * `origin` or `gen`. Returns the stored `(registered_at, gen)` and whether the row was inserted.
   */
  private upsert(shard: string, at: number, gen: number, origin: "shard" | "legacy"): { registeredAt: number; gen: number; inserted: boolean } {
    const [kind, key] = canonicalId(shard);
    const malformed = wellFormed(shard) === shard ? 0 : 1;
    const old = this.rows("SELECT registered_at, gen, origin, malformed FROM _ember_dir_shards WHERE kind = ? AND key = ?", kind, key)[0];
    if (!old) {
      this.db.sql.exec("INSERT INTO _ember_dir_shards (kind, key, registered_at, gen, origin, malformed) VALUES (?, ?, ?, ?, ?, ?)", kind, key, at, gen, origin, malformed);
      this.db.sql.exec(
        "INSERT INTO _ember_dir_stats (kind, shards, bytes, newest) VALUES (?, 1, 0, ?) ON CONFLICT (kind) DO UPDATE SET shards = shards + 1, newest = MAX(COALESCE(newest, 0), excluded.newest)",
        kind,
        at,
      );
      this.bump("_ember_dir_gen_counts", "gen", gen, 1);
      this.bump("_ember_dir_origin_counts", "origin", origin, 1);
      return { registeredAt: at, gen, inserted: true };
    }
    const was = { at: Number(old.registered_at), gen: Number(old.gen), origin: String(old.origin), malformed: Number(old.malformed) };
    const next = { at: Math.min(was.at, at), gen: origin === "shard" ? Math.max(was.gen, gen) : was.gen, origin: origin === "shard" ? "shard" : was.origin, malformed: Math.max(was.malformed, malformed) };
    if (next.at !== was.at || next.gen !== was.gen || next.origin !== was.origin || next.malformed !== was.malformed) {
      this.db.sql.exec("UPDATE _ember_dir_shards SET registered_at = ?, gen = ?, origin = ?, malformed = ? WHERE kind = ? AND key = ?", next.at, next.gen, next.origin, next.malformed, kind, key);
    }
    if (next.gen !== was.gen) {
      this.bump("_ember_dir_gen_counts", "gen", was.gen, -1);
      this.bump("_ember_dir_gen_counts", "gen", next.gen, 1);
    }
    if (next.origin !== was.origin) {
      this.bump("_ember_dir_origin_counts", "origin", was.origin, -1);
      this.bump("_ember_dir_origin_counts", "origin", next.origin, 1);
    }
    return { registeredAt: next.at, gen: next.gen, inserted: false };
  }

  private holdKinds(kinds: Iterable<string>, now: number): void {
    // Read first: a registration again, which changes nothing, then issues no write and opens no guard.
    for (const k of new Set(kinds)) if (!this.rows("SELECT 1 FROM _ember_dir_kinds WHERE ns = ? AND grp = ?", SHARDS, k).length) this.db.sql.exec("INSERT OR IGNORE INTO _ember_dir_kinds (ns, grp, at) VALUES (?, ?, ?)", SHARDS, k, now);
  }

  /**
   * `dirRegister` (catalog §5): the shard's row, after its group's occupancy; the bucket's clock stamps it. Slice 6a′:
   * admission (V16) sheds a re-registration (a row that exists, or a registered shard's call, `rereg`) above its limit
   * and a first registration only at the hard ceiling (`DirectoryBusy`, retryable); a re-registration carrying a
   * generation `g ≥ 1` is the one call whose shed, `late` flag or failure inside this code goes into `g`'s shed record
   * (m10, CR3, DD9, EE17).
   */
  async register(a: DirRegisterArgs): Promise<DirAnswer<DirRegistered>> {
    const bad = this.check(a, [a.shard]);
    if (bad) return bad;
    if (a.report !== undefined && !validReport(a.report)) return refuse("DirectoryMismatch", "report", "a registration's report needs integer epoch, seq and dbSize, and a schema version");
    const gen = Number.isSafeInteger(a.gen) && a.gen! >= 0 ? a.gen! : 0;
    const now = dirNow();
    // A re-registration (a bump's, a legacy shard's): a row that exists, or a registered shard saying so (`rereg`: the
    // bucket lost its row, which is what a bump recovers). Neither: a first registration (the gate's, EE17).
    const rereg = a.rereg === true || this.rows("SELECT 1 FROM _ember_dir_shards WHERE kind = ? AND key = ?", ...canonicalId(a.shard)).length > 0;
    const watched = rereg && gen >= 1;
    this.db.transaction(() => this.touchWatches(now));
    const wait = this.admission.admit(rereg ? "rereg" : "first", now, dirRandom());
    if (wait !== null) {
      if (watched) this.recordShed(gen, now);
      return { ...refuse("DirectoryBusy", "admission", `bucket ${this.b} is above its ${rereg ? "re-registration" : "first-registration"} threshold; retry in ${wait} ms`), retryAfterMs: wait };
    }
    let out: DirAnswer<DirRegistered>;
    try {
      out = await this.registerAdmitted(a, gen, watched);
    } catch (e) {
      if (watched) this.failureSeen(gen);
      throw e;
    }
    if (watched && !out.ok) this.failureSeen(gen);
    return out;
  }

  /** Inside the final transaction, after occupancy. Check the entire batch
   * before opening the write guard, including every affected kind's permit.
   * The caller commits the #218 rows and counters in this same transaction. */
  private ordinaryNames(shards: readonly string[], acks: readonly Occupied[], report = false): boolean {
    const checked = new Set<string>(), insert = new Set<string>();
    for (const shard of shards) {
      const kind = shard.slice(0, shard.indexOf(":"));
      const deployment = this.rangeKinds?.get(kind);
      if (!deployment || insert.has(shard)) continue;
      if (!checked.has(kind)) {
        if (!catalogPermit(this, deployment)) return false;
        // commitOccupied must not replace the root or close the bucket
        // underneath the permission we just read.
        if (!checked.size && !this.sameOpenRoot(acks)) return false;
        checked.add(kind);
      }
      const pair = catalogRecords(this.db, shard);
      const decision = pair && ordinaryCatalogWrite(pair);
      if (!decision || (report && decision !== "replay")) return false;
      if (decision === "insert") insert.add(shard);
    }
    for (const ordinary of insert) insertCatalogCopies(this.db, { ordinary });
    return true;
  }

  private sameOpenRoot(acks: readonly Occupied[]): boolean {
    if (!acks.length) return true;
    const root = this.meta("root_do_id");
    return acks.every(ack => ack.dirDoId === root && ack.state === "open");
  }

  /** Internal inspection of a stable enrollment. Recheck the external
   * storage pin against this bucket's local deployment on every page. */
  rangeInventory(pin: CatalogScope, after: string | null) {
    const deployment = this.rangeKinds?.get(pin.kind);
    return this.db.transaction(() => {
      const scope = deployment && catalogPermit(this, deployment);
      if (!scope || !canEnableCatalog(scope, scope, pin)) throw new Error("Wrong range inventory scope");
      const rows = catalogInventoryRows(this.db, scope, after);
      const held = this.rows("SELECT 1 FROM _ember_dir_kinds WHERE ns = ? AND grp = ?", SHARDS, scope.kind).length > 0;
      if (rows.length && !held) throw new Error("Missing range inventory hold");
      // catalogPermit verified this identity in the same transaction.
      return { scope, after, rows, held, root: this.meta("root_do_id")! };
    });
  }

  /** First creation only (#225). The bucket supplies its layout. The caller
   * supplies the local catalog generation and an authenticated legacy probe.
   * No RPC invokes this method yet. */
  async claimRange(gen: number, request: CreationJournal, evidence: LegacyProbe | null):
    Promise<DirAnswer<Extract<CreationAck, { kind: "claimed" }>>> {
    const j = creationJournal(request);
    const { plan, shard, schema, id } = j;
    const kind = shard.slice(0, shard.indexOf(":"));
    const deployment = this.rangeKinds?.get(kind);
    const conflict = () => refuse("DirectoryMismatch", "range-identity", "Cannot confirm a first range claim");
    if (!deployment || !isCount(gen) || !evidence) return conflict();
    const probe = { ...evidence, scope: { ...evidence.scope } };
    const a = { p: DIR_PROTOCOL, b: this.b, n: deployment.n, incarnation: deployment.incarnation };
    const bad = this.check(a, [shard]);
    if (bad) return bad;

    // Existing names use the lower limit. A creation retry never registers
    // a recovery generation or advances the stored generation.
    const existing = this.rows("SELECT 1 FROM _ember_dir_shards WHERE kind = ? AND key = ?", ...canonicalId(shard)).length > 0;
    const now = dirNow();
    const wait = this.admission.admit(existing ? "rereg" : "first", now, dirRandom());
    if (wait !== null) return { ...refuse("DirectoryBusy", "admission", "Catalog bucket is busy"), retryAfterMs: wait };
    if (this.meta("dir_state") === "closed") {
      const closed = await this.closedRefusal([], a, false);
      if (closed) return closed;
    }

    const decide = () => {
      const permit = catalogPermit(this, deployment);
      if (!permit) return null;
      const pair = catalogRecords(this.db, shard);
      return pair && catalogClaim(j, { local: permit, permit, probe, ...pair });
    };
    // Do not occupy a group for an ineligible request. No result from
    // this preliminary read can authorize the later commit.
    const before = this.db.transaction(decide);
    if (!before) return conflict();
    const acks = await this.occupyAll(a, [kind]);
    if (!Array.isArray(acks)) return acks;
    const closed = await this.closedRefusal(acks, a, false);
    if (closed) return closed;
    const granted = this.db.transaction(() => {
      if (!this.sameOpenRoot(acks)) return false;
      const decision = decide();
      const held = this.rows("SELECT 1 FROM _ember_dir_kinds WHERE ns = ? AND grp = ?", SHARDS, kind).length > 0;
      if (decision === "replay") return held;
      if (decision !== "insert" || before !== "insert" || (!held && !acks.length)) return false;
      const now = dirNow();
      this.holdKinds([kind], now);
      if (!this.upsert(shard, now, gen, "shard").inserted) throw new Error("Expected an unused range name");
      insertCatalogCopies(this.db, j);
      this.markAggregates(now);
      return true;
    });
    return granted ? { ok: true, kind: "claimed", plan, shard, schema, id } : conflict();
  }

  /** A failed re-registration that reached this code (DD9): recorded best-effort, a failure ignored. */
  private failureSeen(gen: number): void {
    try {
      this.recordShed(gen, dirNow());
    } catch (e) {
      console.error(`ember: bucket ${this.b} could not record a failed re-registration of generation ${gen}`, e);
    }
  }

  private async registerAdmitted(a: DirRegisterArgs, gen: number, watched: boolean): Promise<DirAnswer<DirRegistered>> {
    if (DIR_TEST_FLAG && dirTest.failBucket && dirTest.failBucket-- > 0) throw new Error("test: the bucket failed inside its code");
    const kind = a.shard.slice(0, a.shard.indexOf(":"));
    // Paced while closed (§9.1 step 3): within a second of hearing `closed`, no registration reaches the root, whatever its kind.
    if (this.meta("dir_state") === "closed" && Date.now() - this.closedAt < DIR_CLOSED_REASK_MS) return this.held();
    const acks = await this.occupyAll(a, [kind]);
    if (!Array.isArray(acks)) return acks;
    const closed = await this.closedRefusal(acks, a);
    if (closed) return closed;
    const now = dirNow();
    const r = this.db.transaction(() => {
      if (this.rangeKinds && !this.ordinaryNames([a.shard], acks)) return null;
      this.commitOccupied(acks);
      this.holdKinds([kind], now);
      // A late re-registration (CR3) counts exactly like a shed, in the registration's transaction.
      if (watched && a.late === true) this.recordShed(gen, now);
      const up = this.upsert(a.shard, now, gen, "shard");
      if (up.inserted) this.markAggregates(now);
      // The carried report (V15), by `dirReport`'s rule: a row this registration inserted reads (0, 0) (EE18), so it
      // takes the report's pair.
      const rep = a.report ? this.applyReport(a.shard, a.report.epoch, a.report.seq, a.report, now) : null;
      return { ...up, rep: rep && "applied" in rep ? rep : null };
    });
    if (!r) return rangeConflict();
    return { ok: true, registeredAt: r.registeredAt, gen: r.gen, p: DIR_PROTOCOL, layout: this.record()!, ...(r.rep ? { report: r.rep } : {}) };
  }

  /**
   * `dirReport` (catalog §7.1, CR8, DD13, FF1): applied only when `(epoch, seq)` is above the row's pair; refused with
   * the row's pair otherwise (rule 3); `unknown` without a row (the shard registers again with the report attached,
   * V15). The first class admission sheds (§2, V16). Not refused while `closed`: a report changes no row's identity.
   */
  report(a: DirReportArgs): DirAnswer<DirReportAnswer> {
    const bad = this.check(a, [a.shard]);
    if (bad) return bad;
    if (!validReport({ ...a.report, epoch: a.epoch, seq: a.seq })) return refuse("DirectoryMismatch", "report", "a report needs integer epoch, seq and dbSize, and a schema version");
    const now = dirNow();
    const wait = this.admission.admit("report", now, dirRandom());
    if (wait !== null) return { ...refuse("DirectoryBusy", "admission", `bucket ${this.b} is above its report threshold; retry in ${wait} ms`), retryAfterMs: wait };
    const ans = this.db.transaction(() => {
      if (this.rangeKinds && !this.ordinaryNames([a.shard], [], true)) return null;
      return this.applyReport(a.shard, a.epoch, a.seq, a.report, now);
    });
    return ans ? { ok: true, ...ans } : rangeConflict();
  }

  /**
   * `dirReportFence` (catalog §7.1 rule 2, DD13, EE13, FF2): the registration upsert of §5 (a row the bucket lacks is
   * inserted, after its group's occupancy) plus, in the same transaction, `report_epoch + 1` and `report_seq = 0`, so
   * every report produced before it is refused. Never shed (§2). Refused while `closed`, like a registration (§9.1
   * step 3: the copy's verify must not see a row it did not copy); the caller's restore then proceeds unfenced (rule 2)
   * or retries (rule 2a). Answers the new pair.
   */
  async fence(a: DirRegisterArgs): Promise<DirAnswer<{ epoch: number; seq: number }>> {
    const bad = this.check(a, [a.shard]);
    if (bad) return bad;
    this.admitted("fence");
    const gen = Number.isSafeInteger(a.gen) && a.gen! >= 0 ? a.gen! : 0;
    const kind = a.shard.slice(0, a.shard.indexOf(":"));
    if (this.meta("dir_state") === "closed" && Date.now() - this.closedAt < DIR_CLOSED_REASK_MS) return this.held(false);
    const acks = await this.occupyAll(a, [kind]);
    if (!Array.isArray(acks)) return acks;
    const closed = await this.closedRefusal(acks, a, false);
    if (closed) return closed;
    const now = dirNow();
    const epoch = this.db.transaction(() => {
      if (this.rangeKinds && !this.ordinaryNames([a.shard], acks)) return null;
      this.commitOccupied(acks);
      this.holdKinds([kind], now);
      if (this.upsert(a.shard, now, gen, "shard").inserted) this.markAggregates(now);
      const [k, key] = canonicalId(a.shard);
      return Number(this.rows("UPDATE _ember_dir_shards SET report_epoch = COALESCE(report_epoch, 0) + 1, report_seq = 0 WHERE kind = ? AND key = ? RETURNING report_epoch", k, key)[0]!.report_epoch);
    });
    return epoch === null ? rangeConflict() : { ok: true, epoch, seq: 0 };
  }

  /** A schema version's id in `_ember_dir_schemas` (§2), inserted on first use. */
  private schemaId(version: string): number {
    this.db.sql.exec("INSERT OR IGNORE INTO _ember_dir_schemas (version) VALUES (?)", version);
    return Number(this.rows("SELECT id FROM _ember_dir_schemas WHERE version = ?", version)[0]!.id);
  }

  /** `_ember_dir_schema_counts(kind, schema_id) += d`, the row deleted at 0 (CR1, DD11: only schemas some row is on). */
  private schemaCount(kind: string, id: number, d: number): void {
    this.db.sql.exec("INSERT INTO _ember_dir_schema_counts (kind, schema_id, n) VALUES (?, ?, ?) ON CONFLICT (kind, schema_id) DO UPDATE SET n = n + excluded.n", kind, id, d);
    if (d < 0) this.db.sql.exec("DELETE FROM _ember_dir_schema_counts WHERE kind = ? AND schema_id = ? AND n <= 0", kind, id);
  }

  /**
   * The report rule (§7.1 rule 1), inside the caller's transaction: applied when `(epoch, seq)` is lexicographically
   * above the row's `(report_epoch, report_seq)` (NULL as 0, EE18), with the counters in the same transaction (F13):
   * `bytes` moves by the size's change, and the row's schema transition moves `_ember_dir_schema_counts` (CR1). A
   * report without a schema version keeps the row's.
   */
  private applyReport(shard: string, epoch: number, seq: number, r: DirReportData, now: number): DirReportAnswer {
    const [kind, key] = canonicalId(shard);
    const old = this.rows("SELECT schema_id, db_size, report_epoch, report_seq FROM _ember_dir_shards WHERE kind = ? AND key = ?", kind, key)[0];
    if (!old) return { unknown: true };
    const have = { epoch: Number(old.report_epoch ?? 0), seq: Number(old.report_seq ?? 0) };
    if (!(epoch > have.epoch || (epoch === have.epoch && seq > have.seq))) return { applied: false, ...have };
    const was = old.schema_id === null ? null : Number(old.schema_id);
    const sid = r.schemaVersion === null ? was : this.schemaId(r.schemaVersion);
    this.db.sql.exec(
      "UPDATE _ember_dir_shards SET schema_id = ?, db_size = ?, last_write = COALESCE(?, last_write), reported_at = ?, report_epoch = ?, report_seq = ? WHERE kind = ? AND key = ?",
      sid, r.dbSize, r.lastWrite, now, epoch, seq, kind, key,
    );
    const grew = r.dbSize - Number(old.db_size ?? 0);
    if (grew !== 0) this.db.sql.exec("UPDATE _ember_dir_stats SET bytes = bytes + ? WHERE kind = ?", grew, kind);
    if (sid !== was) {
      if (was !== null) this.schemaCount(kind, was, -1);
      if (sid !== null) this.schemaCount(kind, sid, 1);
    }
    if (grew !== 0 || sid !== was) this.markAggregates(now);
    return { applied: true, epoch, seq };
  }

  // ---------------------------------------------------------------- the aggregates' D1 path (§7.1)

  /**
   * A counter changed (inside its transaction): the `shard_buckets` row is due within `AGG_DELAY_MS`, once, and the
   * change is noted (`agg_dirty`) for a write in flight, whose success then sets the next one (review A M2).
   */
  private markAggregates(now: number): void {
    if (this.meta("agg_dirty") === null) this.setMeta("agg_dirty", "1");
    if (this.meta("agg_due") !== null) return;
    const at = now + AGG_DELAY_MS;
    this.setMeta("agg_due", String(at));
    this.aggArm = at;
  }

  /** The aggregates' write time a change set since the last call (null: none), for the Shard's alarm. */
  takeAggArm(): number | null {
    const at = this.aggArm;
    this.aggArm = null;
    return at;
  }

  /** When the aggregates' write is due (null: nothing changed since the last write). */
  aggDue(): number | null {
    const v = this.meta("agg_due");
    return v === null ? null : Number(v);
  }

  /** The `shard_buckets.stats` blob (§7.1, DD11): the per-kind counters and the per-schema counts. */
  stats(): DirBucketStats {
    const out: DirBucketStats = { v: 1, seq: Number(this.meta("agg_seq") ?? "0"), shards: 0, bytes: 0, kinds: {}, schemas: {} };
    for (const r of this.rows("SELECT kind, shards, bytes, newest FROM _ember_dir_stats ORDER BY kind")) {
      const k = { shards: Number(r.shards), bytes: Number(r.bytes), newest: r.newest === null ? null : Number(r.newest) };
      out.kinds[String(r.kind)] = k;
      out.shards += k.shards;
      out.bytes += k.bytes;
    }
    for (const r of this.rows("SELECT c.kind, s.version, c.n FROM _ember_dir_schema_counts c JOIN _ember_dir_schemas s ON s.id = c.schema_id ORDER BY c.kind, s.version")) {
      (out.schemas[String(r.kind)] ??= {})[String(r.version)] = Number(r.n);
    }
    return out;
  }

  /**
   * The bucket's alarm duty (§7.1): once `agg_due` passed, one upsert of `shard_buckets(project, env, incarnation,
   * bucket, stats, at)` through `EMBER_REGISTRY` (`at` stamped by D1, W2), creating the table when it is missing (§7.4),
   * so ≤ 1 row per bucket per hour, none while nothing changes. The duty is kept until the write succeeds (review A
   * M2): the snapshot moves `agg_due` to the retry time and clears `agg_dirty`, so a reset during the write leaves it
   * owed (the boot re-arms it), and a change during the write is seen after it. Each snapshot takes the next `agg_seq`,
   * and the upsert replaces only a lower one (m3). Without the binding or a layout there is no reader, and nothing is
   * owed. Returns when the duty is next due (null: nothing owed).
   */
  async flushAggregates(sink: SentinelSink, now: number): Promise<number | null> {
    const due = this.aggDue();
    if (due === null || due > now) return due;
    const rec = this.record();
    if (!sink.db || !rec) {
      this.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k IN ('agg_due', 'agg_dirty')");
      return null;
    }
    let stats = "";
    this.db.transaction(() => {
      this.setMeta("agg_seq", String(Number(this.meta("agg_seq") ?? "0") + 1));
      stats = JSON.stringify(this.stats());
      this.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'agg_dirty'");
      this.setMeta("agg_due", String(now + AGG_RETRY_MS));
    });
    const db = sink.db;
    const upsert = () =>
      db
        .prepare(
          `INSERT INTO shard_buckets (project, env, incarnation, bucket, stats, at) VALUES (?, ?, ?, ?, ?, ${D1_NOW_MS}) ON CONFLICT (project, env, incarnation, bucket) DO UPDATE SET stats = excluded.stats, at = excluded.at WHERE COALESCE(json_extract(excluded.stats, '$.seq'), 0) > COALESCE(json_extract(shard_buckets.stats, '$.seq'), 0)`,
        )
        .bind(sink.project, sink.env, rec.incarnation, this.b, stats)
        .run();
    try {
      try {
        await upsert();
      } catch (e) {
        if (!noSchema(e)) throw e;
        await db.prepare(SHARD_BUCKETS_DDL).bind().run();
        await upsert();
      }
    } catch (e) {
      // Still owed, at the retry time the snapshot set.
      console.error(`ember: bucket ${this.b} could not write its aggregates to the registry (retrying)`, e);
      return this.aggDue();
    }
    // Written: owed again only for a change made since the snapshot, an hour after this write.
    const done = dirNow();
    this.db.transaction(() => {
      if (this.meta("agg_dirty") !== null) this.setMeta("agg_due", String(done + AGG_DELAY_MS));
      else this.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'agg_due'");
    });
    return this.aggDue();
  }

  /** `dirImport` (the legacy copy, §9.2): rows with their `registeredAt`, `origin = legacy`, in one transaction. */
  async import(a: DirImportArgs): Promise<DirAnswer<{ p: number; inserted: number; existing: number }>> {
    if (!Array.isArray(a.rows) || a.rows.length > DIR_IMPORT_MAX) return refuse("DirectoryMismatch", "batch", `dirImport takes 0..${DIR_IMPORT_MAX} rows`);
    const bad = this.check(
      a,
      a.rows.map((r) => r?.shard),
    );
    if (bad) return bad;
    if (a.rows.some((r) => !Number.isSafeInteger(r.registeredAt) || r.registeredAt < 0)) return refuse("DirectoryMismatch", "batch", "dirImport needs an integer registeredAt (ms) per row");
    const wait = this.admission.admit("import", dirNow(), dirRandom());
    if (wait !== null) return { ...refuse("DirectoryBusy", "admission", `bucket ${this.b} is above its import threshold; retry in ${wait} ms`), retryAfterMs: wait };
    const kinds = a.rows.map((r) => r.shard.slice(0, r.shard.indexOf(":")));
    const acks = await this.occupyAll(a, kinds);
    if (!Array.isArray(acks)) return acks;
    const now = Date.now();
    const inserted = this.db.transaction(() => {
      if (this.rangeKinds && !this.ordinaryNames(a.rows.map(r => r.shard), acks)) return null;
      let inserted = 0;
      this.commitOccupied(acks);
      this.holdKinds(kinds, now);
      for (const r of a.rows) if (this.upsert(r.shard, r.registeredAt, 0, "legacy").inserted) inserted++;
      if (inserted) this.markAggregates(dirNow());
      return inserted;
    });
    if (inserted === null) return rangeConflict();
    return { ok: true, p: DIR_PROTOCOL, inserted, existing: a.rows.length - inserted };
  }

  /**
   * `dirPage` (§3): rows of one kind in order-key order, after `after`, at most `limit`, and whether more follow. With
   * `all` (§6.1, `kinds=all`), every kind's rows by full shard name: the kinds sorted by `kind + ":"` (a kind that is a
   * prefix of another, `org`/`org2`, sorts after it), each walked by its primary key, so no query scans the table.
   */
  page(a: DirPageArgs): DirAnswer<{ p: number; rows: DirShardRow[]; more: boolean }> {
    const bad = this.check(a, []);
    if (bad) return bad;
    this.admitted("read");
    if (a.ns !== SHARDS || (typeof a.range !== "string" && a.all !== true)) return refuse("DirectoryMismatch", "namespace", `bucket ${this.b} pages the shards namespace by kind`);
    const limit = Math.min(DIR_PAGE_MAX, Math.max(1, Math.floor(Number(a.limit ?? DIR_PAGE_MAX)) || 1));
    const after = typeof a.after === "string" ? a.after : "";
    const byKind = (kind: string, from: string, n: number) =>
      a.report === true
        ? this.rows(
            "SELECT d.kind, d.key, d.registered_at, d.gen, d.origin, d.malformed, s.version AS schema_version, d.db_size, d.last_write, d.reported_at FROM _ember_dir_shards d LEFT JOIN _ember_dir_schemas s ON s.id = d.schema_id WHERE d.kind = ? AND d.key > ? ORDER BY d.key LIMIT ?",
            kind,
            from,
            n,
          )
        : this.rows("SELECT kind, key, registered_at, gen, origin, malformed FROM _ember_dir_shards WHERE kind = ? AND key > ? ORDER BY key LIMIT ?", kind, from, n);
    let rows: Row[];
    if (a.all === true) {
      // A kind has no ':' (isValidShardName), so its names are exactly [kind + ":", kind + ";") and kinds sorted by
      // `kind + ":"` give the full-name order (§6.1). Names after the cursor: a whole kind that starts after it, the
      // keys after it in the kind it falls in, nothing from a kind that ends before it.
      const kinds = this.rows("SELECT grp FROM _ember_dir_kinds WHERE ns = ?", SHARDS)
        .map((r) => String(r.grp))
        .sort((x, y) => compareCodePoints(`${x}:`, `${y}:`));
      rows = [];
      for (const k of kinds) {
        if (rows.length > limit) break;
        if (compareCodePoints(after, `${k}:`) < 0) rows.push(...byKind(k, "", limit + 1 - rows.length));
        else if (after.startsWith(`${k}:`)) rows.push(...byKind(k, after.slice(k.length + 1), limit + 1 - rows.length));
      }
    } else rows = byKind(a.range, after, limit + 1);
    const more = rows.length > limit;
    return { ok: true, p: DIR_PROTOCOL, rows: rows.slice(0, limit).map((r) => (a.report === true ? { ...toRow(r), ...reportFields(r) } : toRow(r))), more };
  }

  /** `dirGet` (§3): one shard's row, or null. */
  get(a: { b: number; shard: string }): DirAnswer<{ row: DirShardRow | null }> {
    if (typeof a.shard !== "string" || !isValidShardName(a.shard)) return refuse("DirectoryMismatch", "shard", `not a shard name: ${JSON.stringify(a.shard)}`);
    this.admitted("read");
    const mine = this.record();
    if (mine && bucketOf(a.shard, mine.n) !== this.b) return refuse("DirectoryMismatch", "route", `${a.shard} belongs to bucket ${bucketOf(a.shard, mine.n)}, not ${this.b}`);
    const row = this.rows("SELECT kind, key, registered_at, gen, origin, malformed FROM _ember_dir_shards WHERE kind = ? AND key = ?", ...canonicalId(a.shard))[0];
    return { ok: true, row: row ? toRow(row) : null };
  }

  /**
   * `dirSum(b)` (catalog §9.1 step 6, the verify): `DocSetHash` over `{ shard, registeredAt }` of every row, which
   * `global:main` hashes the same way over the legacy table; and `held`, the registrations refused while closed.
   */
  sum(): DirAnswer<DirSum & { state: DirState }> {
    const h = new DocSetHash();
    for (const r of this.db.sql.exec("SELECT kind, key, registered_at FROM _ember_dir_shards")) h.add({ shard: `${String(r.kind)}:${String(r.key)}`, registeredAt: Number(r.registered_at) });
    const kinds = this.rows("SELECT grp FROM _ember_dir_kinds WHERE ns = ? ORDER BY grp", SHARDS).map((r) => String(r.grp));
    return { ok: true, count: h.count, sum: h.sum, held: Number(this.meta("dir_held") ?? "0"), kinds, state: this.meta("dir_state") === "closed" ? "closed" : "open" };
  }

  /**
   * `dirKinds(b)` (§2, V7): the (namespace, group) pairs this bucket holds, and the root identity it remembers (none if
   * it never met a root, Z3): the root's rebuild and refinement read both.
   */
  kinds(): DirAnswer<{ pairs: Array<[string, string]>; rootDoId?: string }> {
    const id = this.meta("root_do_id");
    return { ok: true, pairs: this.heldPairs(), ...(id === null ? {} : { rootDoId: id }) };
  }

  private heldPairs(): Array<[string, string]> {
    return this.rows("SELECT ns, grp FROM _ember_dir_kinds ORDER BY ns, grp").map((r) => [String(r.ns), String(r.grp)]);
  }

  /**
   * The re-assertion (§4.5, V1), once per bucket boot, off every ack path (the Shard runs it in `waitUntil`): every
   * held pair in one `dirOccupy` with the root identity this bucket remembers, so the root re-inserts a lost occupancy
   * row (insert-only) and compares the identity with its own (m2). The answer's identity is remembered. Nothing when
   * the bucket holds no pair or no record. Returns whether it called the root (the Shard records a `_dir.reassert` point
   * for that call, in a scope of its own: the bucket's, never a sharded operation's).
   */
  async reassert(): Promise<"none" | "ok" | "refused"> {
    const pairs = this.heldPairs();
    const rec = this.record();
    if (!pairs.length || !rec) return "none";
    const rootDoId = this.meta("root_do_id");
    const ans = await this.callRoot({ p: DIR_PROTOCOL, b: this.b, pairs, layout: { n: rec.n, incarnation: rec.incarnation }, held: true, ...(rootDoId ? { rootDoId } : {}) });
    if (!ans.ok || !ans.adopted) {
      console.error(`ember: bucket ${this.b} could not re-assert its groups at the directory root: ${ans.ok ? "no layout adopted" : `${ans.code} (${ans.reason}) ${ans.message}`}`);
      return "refused";
    }
    if (!sameDirLayout(ans.record, rec)) return "refused";
    this.db.transaction(() => {
      if (this.meta("root_do_id") !== ans.dirDoId) this.setMeta("root_do_id", ans.dirDoId);
    });
    return "ok";
  }
}

const numOrNull = (v: SqlStorageValue | undefined): number | null => (v === null || v === undefined ? null : Number(v));
function reportFields(r: Row): DirReportFields {
  return { schemaVersion: r.schema_version === null || r.schema_version === undefined ? null : String(r.schema_version), dbSize: numOrNull(r.db_size), lastWrite: numOrNull(r.last_write), reportedAt: numOrNull(r.reported_at) };
}

function toRow(r: Row): DirShardRow {
  return {
    shard: `${String(r.kind)}:${String(r.key)}`,
    kind: String(r.kind),
    key: String(r.key),
    registeredAt: Number(r.registered_at),
    gen: Number(r.gen),
    origin: r.origin === "legacy" ? "legacy" : "shard",
    malformed: Number(r.malformed) === 1,
  };
}

// ------------------------------------------------------------------------------------------------ root

export interface DirOccupyArgs {
  p: number;
  b: number;
  pairs: Array<[string, string]>;
  /** The layout of the bucket's caller: another one than the root's is refused before anything is recorded. */
  layout?: { n: number; incarnation: string };
  /** The root identity the bucket remembers: another one than the root's `dir_do_id` is a reset (§4.5 rule 1, m2). */
  rootDoId?: string;
  /**
   * A re-assertion: the bucket holds these pairs' rows. To a root without a layout that is proof a bucketed root existed
   * even when the bucket remembers no identity (AA5), so it re-adopts like m2 (an older root ignores the field).
   */
  held?: boolean;
}

/**
 * The root's admin read (§4.5, Y1), which never decides and never writes: "no root" for empty storage, "pending" while
 * its boot check has not decided, with `mismatch` (§4.5) when the records a reset could re-adopt disagree (every call is
 * refused, and the next deciding call decides again). `state` is the record's (§9.1); `losses` the loss counters, rows
 * and pending references, null when the root never held one; `restoresLost` (§4.5, m3) a reset lost its restore records;
 * `savedHalfway`, transactions of the root found saved halfway (docs/design/partial-writes.md §4).
 */
export type DirRootStatus = { savedHalfway?: SavedHalfway } & (
  | { root: "none" }
  | { root: "pending"; dirDoId: string; mismatch?: string }
  | { root: "decided"; dirDoId: string; record: DirLayoutRecord | null; occupied: number; state?: DirState | null; losses?: DirLossFacts | null; restoresLost?: boolean }
);

/** A deciding caller of the root (§4.5, Y1) and the evidence it carries: the identity it remembers, its layout. */
export type RootCaller =
  | { by: "bucket"; rootDoId?: string | undefined; layout?: { n: number; incarnation: string } | undefined; held?: boolean }
  | { by: "global"; rootDoId?: string | undefined; layout?: DirLayoutRecord | undefined }
  | { by: "reader"; layout: DirLayoutRecord };

/** The registry as the root reads and writes it (`EMBER_REGISTRY`, D1). */
export interface RootRegistry {
  prepare(sql: string): RootStatement;
  /** D1's atomic batch: every statement or none (§4.4's allocation). */
  batch(statements: RootBound[]): Promise<Array<{ results?: unknown[] }>>;
}
interface RootStatement {
  bind(...v: unknown[]): RootBound;
}
interface RootBound {
  first(): Promise<Record<string, unknown> | null>;
  run(): Promise<unknown>;
}

/** What the root reads besides its storage (§4.5); the Shard builds it from its env and its counted stubs. */
export interface RootHost {
  /** The layout secret, with `born` (null without one). */
  layout(): DirLayout | null;
  /** The generation a root-reset loss records (§4.4: the current one, the secret's highest). */
  gen(): number;
  /** An `ember dev` state (`isLocalDev`; Z2, AA4). */
  local: boolean;
  registry: RootRegistry | undefined;
  project: string;
  env: string;
  /** `global:main`'s answer to the refinement (Z3): the root identity it remembers and its restore traces. */
  evidence(): Promise<{ rootDoId: string | null; traces: boolean }>;
  /** `dirKinds(b)`: the pairs bucket `b` holds and the root identity it remembers (Z3). */
  kinds(b: number): Promise<DirAnswer<{ pairs: Array<[string, string]>; rootDoId?: string | null }>>;
}

/** The boot check's one registry read (§4.5 rule 2): never retried on the call's path. */
const ROOT_REGISTRY_TIMEOUT_MS = 2000;
/** While a conservative loss is refined `reset` and unacknowledged here, the root pulls the registry's ack this often (BB5). */
const ROOT_ACK_PULL_MS = 5 * 60_000;
/** A failed alarm duty (an allocation, the identity, a refinement read) retries after this. */
const DUTY_RETRY_MS = 60_000;

/** A root-reset loss as the root tracks it (§4.5): its reference, its number once allocated, and its refinement. */
interface ResetLoss {
  cause: string;
  /** Rule 4's loss (M3), refined from the alarm. */
  conservative: boolean;
  refined: "new" | "reset" | null;
  loss: number | null;
  /** The buckets' evidence the rebuild gathered (Z3, AA5): another identity, or rows with none remembered. */
  ev?: "reset" | "unknown";
  /** The registry's `root_do_id` for the incarnation, read by the refinement (reset evidence only). */
  reg?: "other" | "none";
  /** BB5: when the alarm next reads the registry's ack. */
  pullAt?: number;
}

/** The registry's answer to the boot check (AA4): a missing table, column or row reads as none. */
/** `aborted`: the incarnation `dir_migrate` names while `migrate --abort` undoes it, or once it did (absent in a read stored by earlier code). */
type RegistryRead = { state: "unbound" } | { state: "unreadable" } | { state: "read"; rootDoId: string | null; n: number | null; incarnation: string | null; aborted?: string | null };

/** A D1 error that means "no such registry table or column" (AA4: none, not unreadable). */
const noSchema = (e: unknown): boolean => /no such (table|column)/i.test(String((e as Error)?.message ?? e));

const LOSS_SQL = {
  // The CLI's allocator (catalog §4.4, 4b2-6, 5a-3): the next number above both counters, the seed and every row.
  insert: `INSERT INTO dir_losses (project, env, incarnation, loss, cause, kind, scope, gen, at, deployed_at)
    SELECT project, env, ?, MAX(dir_loss_since, dir_loss_acked, ?, COALESCE((SELECT MAX(loss) FROM dir_losses l WHERE l.project = e.project AND l.env = e.env AND l.incarnation = ?), 0)) + 1, ?, 'bump', 'all', ?, CAST(unixepoch('subsec') * 1000 AS INTEGER), NULL
    FROM environments e WHERE project = ? AND env = ?
      AND NOT EXISTS (SELECT 1 FROM dir_losses WHERE project = ? AND env = ? AND incarnation = ? AND cause = ?)
    ON CONFLICT DO NOTHING`,
  byCause: "SELECT loss, gen, at FROM dir_losses WHERE project = ? AND env = ? AND incarnation = ? AND cause = ?",
  // The counter raised to the cause's number in the same batch as the insert (§4.4: one D1 batch, atomic).
  since: `UPDATE environments SET dir_loss_since = MAX(dir_loss_since, COALESCE((SELECT loss FROM dir_losses WHERE project = ? AND env = ? AND incarnation = ? AND cause = ?), 0))
    WHERE project = ? AND env = ?`,
};

/**
 * The root's one registry read (§4.5 rule 2): its identity, its layout, and the incarnation an abort is undoing or
 * undid (`dir_migrate`'s step `aborting` or `aborted`, a JSON column the CLI writes; an unparsable one names none).
 * `dir_migrate` precedes `root_do_id` in the registry's column migration (§7.4), so a registry with one has the other.
 */
const REGISTRY_READ_SQL = `SELECT root_do_id, dir_buckets, dir_incarnation,
    CASE WHEN json_valid(dir_migrate) THEN CASE WHEN json_extract(dir_migrate, '$.step') IN ('aborting', 'aborted') THEN json_extract(dir_migrate, '$.incarnation') END END AS dir_aborted
  FROM environments WHERE project = ? AND env = ?`;

export class DirRoot extends DirectoryObject {
  /** The boot check in flight: concurrent deciding calls await this one decision (I6). */
  private deciding: Promise<void> | null = null;

  constructor(
    storage: DurableObjectStorage,
    role: DirRole,
    persisted: boolean,
    private readonly host: RootHost,
  ) {
    super(storage, role, persisted);
  }

  private get dirDoId(): string {
    return this.meta("dir_do_id")!;
  }

  // ---------------------------------------------------------------- the boot check (§4.5, V1, M3, M4, Y1, Y2)

  /**
   * Every deciding call runs this first (Y1): an empty root runs its first transaction (the marker, `dir_role`, a fresh
   * `dir_do_id` and `boot_check = pending`, M4); a pending check is decided once per attempt (single flight: concurrent
   * calls await the one in flight) and no deciding call is answered before it (I6). A root of earlier code has no
   * `boot_check` and is decided (Y2). Then a caller that remembers another identity takes the reset path, whenever it
   * arrives (m2). The one undecided outcome is a mismatch (§4.5): the check stays pending, every call is refused with
   * `mismatch`, and the next deciding call decides again.
   */
  private async ready(c: RootCaller): Promise<DirRefusal | null> {
    this.firstTransaction(ROOT_DDL, () => {
      this.setMeta("dir_do_id", crypto.randomUUID());
      this.setMeta("boot_check", "pending");
    });
    if (this.meta("boot_check") === "pending") {
      this.deciding ??= this.bootCheck(c).finally(() => (this.deciding = null));
      try {
        await this.deciding;
      } catch (e) {
        // Nothing was committed (§4.5, M4): still pending, refused as such, decided again by the next deciding call.
        console.error("ember: the directory root could not commit its boot check (the next call decides again)", e);
      }
      if (this.meta("boot_check") === "pending") return this.undecided();
    }
    try {
      if (c.by !== "reader" && c.rootDoId && c.rootDoId !== this.dirDoId) return await this.otherIdentity(c);
      // A bucket that remembers no identity, calling a root without a layout (a bucket remembering this very root is no
      // evidence: this root answered it, so it dropped its layout on purpose, `migrate --abort`). Its re-assertion of
      // rows it holds (AA5) is the same proof as an older identity, since only an adopted root ever acknowledged rows.
      if (c.by === "bucket" && c.layout && !c.rootDoId && !this.record()) {
        if (c.held) return await this.otherIdentity(c);
        // Any other call: a conservative reset, under this version's own matching secret only.
        const r = await this.readopt(c.layout, false);
        return r === "taken" ? null : r;
      }
    } catch (e) {
      console.error("ember: the directory root could not take the reset path for a call (it retries)", e);
      return refuse("DirectoryMismatch", "pending", "the directory root could not record a reset this call proves; retry");
    }
    return null;
  }

  /** The refusal of a root whose check has not decided: its mismatch (§4.5), or still pending. */
  private undecided(): DirRefusal {
    const m = this.mismatchFacts();
    return m ? refuse("DirectoryMismatch", "mismatch", m.message) : refuse("DirectoryMismatch", "pending", "the directory root's boot check has not decided yet; retry");
  }

  /** A mismatch (§4.5): the message, and the registry read it was decided from (reused, so D1 is read once per storage lifetime). */
  private mismatchFacts(): { message: string; reg: RegistryRead } | null {
    const v = this.meta("dir_mismatch");
    if (v === null) return null;
    try {
      const m = JSON.parse(v) as { message?: unknown; reg?: RegistryRead };
      if (typeof m.message === "string" && m.reg && typeof m.reg === "object") return { message: m.message, reg: m.reg };
    } catch {
      // Unreadable: refused as a mismatch, decided again with a fresh read.
    }
    return { message: v, reg: { state: "unreadable" } };
  }

  /**
   * The decision (§4.5), from evidence that never includes a call to `global:main` (D16, M3): (1) the caller remembers
   * another identity: reset; (2) the secret's `born` and the registry's `root_do_id` for the incarnation (one read, a
   * 2 s timeout; a missing table, column or row is none, AA4): born decides reset or new, `born` without a registry
   * binding is new only under `ember dev` (Z2), and a registry identity is a reset in any environment; (3)
   * `global:main` as the caller: new; (4) anything else: a conservative reset. Committed in one transaction with
   * `boot_check = done` (M4). Evidence that throws is rule 4's (the conservative reset is recorded, never re-run).
   *
   * A reset (conservative or not) whose records disagree (the layout it would re-adopt, the secret's, the registry's)
   * commits only the mismatch, with the registry read it saw: the check stays pending and refuses every call, and the
   * next deciding call decides again from that read and the secret then in force, so a corrected secret ends it.
   */
  private async bootCheck(c: RootCaller): Promise<void> {
    const own = this.dirDoId;
    const stored = this.mismatchFacts();
    let secret: DirLayout | null = null;
    let decided: "new" | "reset" | "conservative" | null = c.by !== "reader" && c.rootDoId && c.rootDoId !== own ? "reset" : null;
    // Only a registry answer is reused (an unbound or unreadable one, or rule 1's no read at all, is read again).
    let reg: RegistryRead = stored?.reg.state === "read" ? stored.reg : { state: "unbound" };
    let read = reg.state === "read";
    try {
      secret = this.host.layout();
      if (decided === null) {
        read = true;
        const mine = this.layoutOf(c, secret);
        if (reg.state !== "read") reg = await this.readRegistry();
        const other = reg.state === "read" && this.otherRoot(reg, mine?.incarnation ?? null);
        if (secret?.born) decided = reg.state === "read" ? (other ? "reset" : "new") : reg.state === "unbound" && this.host.local ? "new" : "conservative";
        else if (other) decided = "reset";
        else decided = c.by === "global" ? "new" : "conservative";
      }
    } catch (e) {
      console.error("ember: the directory root's boot check could not gather its evidence: rule 4 decides (a conservative reset)", e);
    }
    const verdict = decided ?? "conservative";
    // What the root adopts: a reset's record (the caller's, else the secret's), or a born root's `new` from the secret
    // (K6). A `new` without `born` adopts nothing (`migrate`'s `adopt` does); a reset with no record at hand (no caller
    // layout and no secret: a version without `EMBER_DIR_LAYOUT`) adopts nothing either, and the first bucket that
    // carries the older identity re-adopts it (m2, `otherIdentity`), since a bucket only remembers a root that adopted.
    const found = verdict === "new" ? (secret?.born ? this.recordOf(secret) : null) : this.layoutOf(c, secret);
    // A record to adopt is checked against the registry even when rule 1 decided without it, or the secret could not be
    // read (review B on #379, nm1 and NB1): its disagreement is the mismatch, its `dir_migrate` an abort.
    if (found && !read) {
      try {
        reg = await this.readRegistry();
      } catch (e) {
        console.error("ember: the directory root could not read the registry for its boot check", e);
      }
    }
    // An aborted layout is never re-adopted, nor one nothing but the caller names (`barred`).
    const take = found && !this.barred(found, secret, reg) ? found : null;
    // Every other record read must agree (§4.5): the caller's, the secret's and the registry's.
    const off = take ? this.disagreeing(take, [c.layout ?? null, secret, this.registryRecord(reg)]) : null;
    try {
      this.commitDecision(verdict, take, off, reg, own);
    } catch (e) {
      // The commit itself failed (Mira on #379): rule 4's decision without a layout, the smallest commit, so the check
      // is not re-run on every call; the first bucket that proves a layout re-adopts it (m2). If even that fails, the
      // check stays pending (nothing committed) and `ready` refuses the call.
      console.error("ember: the directory root could not commit its decision: rule 4 without a layout", e);
      this.db.transaction(() => {
        this.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'dir_mismatch'");
        this.setMeta("boot_check", "done");
        // Not `armOwed`: it parses what is stored, and a value it cannot read would undo this commit too.
        this.arm();
      });
    }
    this.afterDecision();
  }

  /** The decision's one transaction (M4): a mismatch alone, or the adoption, the reset's records and `boot_check = done`. */
  private commitDecision(verdict: "new" | "reset" | "conservative", take: DirLayoutRecord | null, off: DirLayoutRecord | null, reg: RegistryRead, own: string): void {
    this.db.transaction(() => {
      if (off && take) {
        this.setMeta("dir_mismatch", JSON.stringify({ message: this.mismatchMessage(take, off), reg }));
        return;
      }
      this.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'dir_mismatch'");
      if (take) this.adoptOpen(take);
      if (verdict !== "new" && take) {
        this.saveReset({ cause: `root-reset:${own}`, conservative: verdict === "conservative", refined: null, loss: null });
        this.setMeta("restores_lost", "1");
      } else if (verdict === "reset") this.setMeta("restores_lost", "1");
      // A conservative reset without a layout (Y1) sets nothing: only `global:main` writes restore records, and its
      // next call carries the older identity if a root existed (m2).
      this.setMeta("boot_check", "done");
      this.armOwed();
    });
  }

  /**
   * Whether `rec` must not be (re-)adopted (Gitar and review B on #379): `migrate --abort` dropped a layout here
   * (`dir_aborted`, which only `adopt` clears), the registry says an abort is undoing or undid that incarnation (which
   * survives this root's storage), or no record but the caller's exists (no secret and no registry record, as after
   * `--abort`'s step 3: a bucket's own record is evidence of a root, not of a layout still in force). A secret or a
   * registry record that names another layout is not barred here: it is the mismatch (`disagreeing`).
   */
  private barred(rec: DirLayoutRecord, secret: DirLayout | null, reg: RegistryRead): boolean {
    if (this.meta("dir_aborted") !== null) return true;
    if (reg.state === "read" && reg.aborted === rec.incarnation) return true;
    return secret === null && this.registryRecord(reg) === null;
  }

  /** Adopts `rec` in state `open` (a reset during `migrate` loses `closed`, which `migrate` detects, H8) and owes the identity's record. */
  private adoptOpen(rec: DirLayoutRecord): void {
    this.setMeta("dir_layout", JSON.stringify(rec));
    this.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'dir_state'");
    this.setMeta("id_owed", "1");
  }

  /** Decided and committed: the owed losses. */
  private afterDecision(): void {
    try {
      this.lossOwed();
    } catch (e) {
      // The alarm, armed with the decision, allocates what is owed.
      console.error("ember: the directory root could not record its owed loss after deciding (the alarm retries)", e);
    }
  }

  private recordOf(l: { n: number; incarnation: string }): DirLayoutRecord {
    return { layout: "buckets", n: l.n, incarnation: l.incarnation };
  }

  /** The registry's layout for the environment, when the read found one. */
  private registryRecord(reg: RegistryRead): DirLayoutRecord | null {
    return reg.state === "read" && reg.n !== null && reg.incarnation !== null ? this.recordOf({ n: reg.n, incarnation: reg.incarnation }) : null;
  }

  /** The first of `others` that names another layout than `rec`. */
  private disagreeing(rec: DirLayoutRecord, others: ReadonlyArray<{ n: number; incarnation: string } | null>): DirLayoutRecord | null {
    for (const o of others) if (o && !sameDirLayout(rec, this.recordOf(o))) return this.recordOf(o);
    return null;
  }

  private mismatchMessage(a: DirLayoutRecord, b: DirLayoutRecord): string {
    return `the directory root's storage was reset, and the layouts it could re-adopt disagree (n = ${a.n}, incarnation ${a.incarnation}; n = ${b.n}, incarnation ${b.incarnation}): every call is refused until the layout secret matches the registry`;
  }

  /** The record a reset would re-adopt: the caller's, else the secret's. */
  private layoutOf(c: RootCaller, secret: DirLayout | null): DirLayoutRecord | null {
    return c.layout ? this.recordOf(c.layout) : secret ? this.recordOf(secret) : null;
  }

  /** Whether the registry names another root of this incarnation (rule 2). */
  private otherRoot(reg: Extract<RegistryRead, { state: "read" }>, incarnation: string | null): boolean {
    return reg.rootDoId !== null && reg.rootDoId !== this.dirDoId && (incarnation === null || reg.incarnation === null || reg.incarnation === incarnation);
  }

  /** The boot check's registry read (rule 2, AA4): unbound, unreadable (a transport failure or the timeout), or read. */
  private async readRegistry(): Promise<RegistryRead> {
    const db = this.host.registry;
    if (!db) return { state: "unbound" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const read =
        DIR_TEST_FLAG && dirTest.registryRead
          ? dirTest.registryRead()
          : db.prepare(REGISTRY_READ_SQL).bind(this.host.project, this.host.env).first();
      // A read that settles after the timeout is dropped, never an unhandled rejection.
      Promise.resolve(read).catch(() => {});
      const timeout = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), (DIR_TEST_FLAG ? dirTest.registryTimeoutMs : undefined) ?? ROOT_REGISTRY_TIMEOUT_MS)));
      const row = await Promise.race([read, timeout]);
      if (row === "timeout") return { state: "unreadable" };
      const text = (v: unknown) => (typeof v === "string" && v ? v : null);
      return { state: "read", rootDoId: text(row?.root_do_id), n: Number.isSafeInteger(row?.dir_buckets) ? Number(row!.dir_buckets) : null, incarnation: text(row?.dir_incarnation), aborted: text(row?.dir_aborted) };
    } catch (e) {
      if (noSchema(e)) return { state: "read", rootDoId: null, n: null, incarnation: null, aborted: null };
      console.error("ember: the directory root could not read the registry for its boot check", e);
      return { state: "unreadable" };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * A call remembering another identity, at any time (m2), or a bucket re-asserting rows it holds to a root without a
   * layout: a root holding a layout records a `bump` loss over every
   * bucket, cause `root-reset:<own id>` (one per storage lifetime), with its rebuild; on a conservative one it is
   * evidence the refinement did not see (Z3). A root without a layout that a bucket calls with its layout re-adopts it:
   * a bucket only remembers a root that answered it `adopted` (`commitOccupied`, `reassert`), so a bucketed root existed
   * and this one lost it (a `new` decided wrongly, or a reset with no record at hand). That is the boot check's reset,
   * checked the same way (against the secret and the registry: a disagreement puts the root back to pending with its
   * mismatch) and adopted `open`. A root without a layout called by `global:main` (a `global` environment's: it has no
   * buckets) only loses its restore records (Y10). Either way `restores_lost` (m3).
   */
  private async otherIdentity(c: RootCaller): Promise<DirRefusal | null> {
    if (!this.record() && c.by === "bucket" && c.layout) {
      // A re-adoption answers here, so a conservative reset loss already held unrefined would miss m2's `refined =
      // reset` (review B, nn1). Unreachable: a root holds reset facts without a record only after `--abort` dropped
      // the record, and its tombstone bars every re-adoption there.
      const r = await this.readopt(c.layout, true);
      if (r !== "taken") return r;
    }
    const rec = this.record();
    this.db.transaction(() => {
      if (this.meta("restores_lost") !== "1") this.setMeta("restores_lost", "1");
      const r = this.resetFacts();
      if (rec && !r) this.saveReset({ cause: `root-reset:${this.dirDoId}`, conservative: false, refined: null, loss: null });
      else if (rec && r!.conservative && r!.refined !== "reset") this.markReset(r!);
      this.armOwed();
    });
    this.afterDecision();
    return null;
  }

  /**
   * The reset's adoption on a decided root without a layout, from a bucket's call carrying `layout` (§4.5 m2): checked
   * against the secret and the registry (a disagreement puts the root back to `pending` with its mismatch) and adopted
   * `open` with `restores_lost`. With `proof` (an older identity, held rows) the loss is a reset's; without, it is
   * rule 4's conservative loss, and only when this root's own version carries the same layout secret: a non-born
   * environment's secret exists only after `start` adopted at the root (and is gone after `--abort`'s step 1), a born
   * root adopts it when it decides, so a root without a layout under that secret lost it. "taken": another call adopted
   * meanwhile.
   */
  private async readopt(layout: { n: number; incarnation: string }, proof: boolean): Promise<DirRefusal | null | "taken"> {
    const take = this.recordOf(layout);
    let secret: DirLayout | null = null;
    let reg: RegistryRead = { state: "unbound" };
    try {
      secret = this.host.layout();
      // Without proof, only this version's own matching secret counts: checked before any D1 read.
      if (!proof && !(secret && sameDirLayout(take, this.recordOf(secret)))) return null;
      reg = await this.readRegistry();
    } catch (e) {
      // Checked against what was read: the caller's record is the evidence (without proof, nothing is adopted).
      console.error("ember: the directory root could not read the records a re-adoption is checked against", e);
      if (!proof) return null;
    }
    if (this.meta("boot_check") === "pending") return this.undecided();
    if (this.record()) return "taken";
    if (this.barred(take, secret, reg)) return null;
    const off = this.disagreeing(take, [secret, this.registryRecord(reg)]);
    this.db.transaction(() => {
      if (off) {
        this.setMeta("dir_mismatch", JSON.stringify({ message: this.mismatchMessage(take, off), reg }));
        this.setMeta("boot_check", "pending");
        return;
      }
      this.adoptOpen(take);
      this.setMeta("restores_lost", "1");
      if (!this.resetFacts()) this.saveReset({ cause: `root-reset:${this.dirDoId}`, conservative: !proof, refined: null, loss: null });
      this.armOwed();
    });
    if (off) return this.undecided();
    this.afterDecision();
    return null;
  }

  /** Reset evidence on a conservative loss (Z3): `refined = reset`; an acknowledged one also owes the evidence loss. */
  private markReset(r: ResetLoss): void {
    this.saveReset({ ...r, refined: "reset", pullAt: 0 });
    if (r.loss !== null && Number(this.meta("loss_acked") ?? "0") >= r.loss) this.oweEvidence();
  }

  /** `root-reset-evidence:<own id>` (Z3, AA5): not conservative, its own rebuild, recovered like a reset's. */
  private oweEvidence(): void {
    if (this.meta("evidence_loss") === null) this.setMeta("evidence_loss", JSON.stringify({ cause: `root-reset-evidence:${this.dirDoId}`, loss: null }));
  }

  private resetFacts(): ResetLoss | null {
    const v = this.meta("reset_loss");
    return v === null ? null : (JSON.parse(v) as ResetLoss);
  }
  private saveReset(r: ResetLoss): void {
    this.setMeta("reset_loss", JSON.stringify(r));
  }

  /** The loss references not yet allocated (the decision commits before any allocation, §4.5). */
  private owed(): Array<{ key: "reset_loss" | "evidence_loss"; cause: string }> {
    const out: Array<{ key: "reset_loss" | "evidence_loss"; cause: string }> = [];
    for (const key of ["reset_loss", "evidence_loss"] as const) {
      const v = this.meta(key);
      const r = v === null ? null : (JSON.parse(v) as { cause: string; loss: number | null });
      if (r && r.loss === null) out.push({ key, cause: r.cause });
    }
    return out;
  }

  /** A loss reference got its number (a recorded row of its cause). */
  private numbered(cause: string, loss: number): void {
    for (const key of ["reset_loss", "evidence_loss"] as const) {
      const v = this.meta(key);
      const r = v === null ? null : (JSON.parse(v) as { cause: string; loss: number | null });
      if (r && r.cause === cause && r.loss === null) this.setMeta(key, JSON.stringify({ ...r, loss }));
    }
  }

  /**
   * After a decision or new evidence: without `EMBER_REGISTRY` the root is the allocator and records the owed losses
   * at once (§4.4); with it the alarm has the registry allocate them. Nothing here waits on D1 or `global:main`.
   */
  private lossOwed(): void {
    if (!this.host.registry) {
      for (const o of this.owed()) {
        const a = this.losses({ record: { cause: o.cause, kind: "bump", scope: "all", gen: this.host.gen() } }, false);
        if (!a.ok) console.error(`ember: the directory root could not record its loss ${o.cause}: ${a.message}`);
      }
    }
  }

  /**
   * In the transaction of a decision or new evidence: the alarm (`duties`), which allocates the losses, runs the rebuild
   * and the refinement and records the identity.
   */
  private armOwed(): void {
    if (this.owed().length || this.meta("id_owed") !== null || this.meta("reset_loss") !== null) this.arm();
  }

  /**
   * The alarm's duties after a decision (§4.5), in order: the owed losses allocated by the registry (its numbers, by
   * cause, so a retry never allocates twice); the occupancy rebuilds (`rebuildStep`); the refinement of a conservative
   * loss; the identity recorded in the registry; BB5's pull of the registry's ack. Returns when the next is due.
   */
  async duties(): Promise<number | null> {
    if (!this.persisted || this.meta("boot_check") === "pending") return null;
    let next: number | null = null;
    const due = (t: number | null) => {
      if (t !== null) next = next === null ? t : Math.min(next, t);
    };
    if (this.owed().length && !(await this.allocateInRegistry())) due(Date.now() + DUTY_RETRY_MS);
    due(await this.rebuildStep());
    due(await this.refineStep());
    if (this.meta("id_owed") !== null && !(await this.recordIdentity())) due(Date.now() + DUTY_RETRY_MS);
    due(await this.pullAck());
    return next;
  }

  /** The owed losses through the registry's allocator (§4.4, the statements of 4b2-6), then mirrored here. */
  private async allocateInRegistry(): Promise<boolean> {
    const db = this.host.registry;
    const rec = this.record();
    if (!db) {
      this.lossOwed();
      return this.owed().length === 0;
    }
    if (!rec) return true;
    const k = [this.host.project, this.host.env];
    for (const o of this.owed()) {
      try {
        // The insert, the counter and the read of the cause's row in one atomic batch (§4.4).
        const out = await db.batch([
          db.prepare(LOSS_SQL.insert).bind(rec.incarnation, Number(this.meta("loss_since") ?? "0"), rec.incarnation, o.cause, this.host.gen(), ...k, ...k, rec.incarnation, o.cause),
          db.prepare(LOSS_SQL.since).bind(...k, rec.incarnation, o.cause, ...k),
          db.prepare(LOSS_SQL.byCause).bind(...k, rec.incarnation, o.cause),
        ]);
        const row = out[2]?.results?.[0] as Record<string, unknown> | undefined;
        if (!row) return false;
        const a = this.losses({ record: { loss: Number(row.loss), cause: o.cause, kind: "bump", scope: "all", gen: Number(row.gen ?? 0), at: Number(row.at) } }, true);
        if (!a.ok) throw new Error(a.message);
      } catch (e) {
        console.error(`ember: the directory root could not have the registry allocate its loss ${o.cause} (retrying)`, e);
        return false;
      }
    }
    return true;
  }

  /**
   * The refinement of a conservative loss (M3, Y5, Z3), off every first-write path. Reset evidence: a bucket or
   * `global:main` remembering another identity, a bucket holding rows with none (unknown: it vetoes `new`, AA5), the
   * registry naming another root, a restore trace in `global:main`. `new` only once the rebuild read every bucket
   * (each bucket's `dirKinds` answer), none disagreed, and `global:main` answered without evidence. A refinement never
   * deletes or acknowledges a loss. Returns when to try again (null: nothing to do, or the rebuild drives it).
   */
  private async refineStep(): Promise<number | null> {
    let r = this.resetFacts();
    if (!r || !r.conservative || r.refined !== null || r.loss === null) return null;
    if (this.host.registry && r.reg === undefined) {
      const reg = await this.readRegistry();
      if (reg.state === "unreadable") return Date.now() + DUTY_RETRY_MS;
      r = { ...this.resetFacts()!, reg: reg.state === "read" && this.otherRoot(reg, this.record()?.incarnation ?? null) ? "other" : "none" };
      this.saveReset(r);
    }
    if (r.refined !== null) return null;
    if (r.ev === "reset" || r.reg === "other") return this.refined(true);
    if (r.ev === "unknown" || !this.rebuildDone(r.loss!)) return null;
    let gm: { rootDoId: string | null; traces: boolean };
    try {
      gm = await this.host.evidence();
    } catch (e) {
      console.error("ember: the directory root could not ask global:main for its refinement (retrying)", e);
      return Date.now() + DUTY_RETRY_MS;
    }
    return this.refined(gm.traces || (gm.rootDoId !== null && gm.rootDoId !== this.dirDoId));
  }

  /** Commits the refinement, re-read after the awaits: a bucket's evidence that arrived meanwhile decides over them. */
  private refined(reset: boolean): number | null {
    const r = this.resetFacts();
    if (!r || r.refined !== null) return null;
    if (!reset && r.ev === "unknown") return null;
    if (r.ev === "reset") reset = true;
    this.db.transaction(() => {
      if (reset) this.markReset(r);
      else this.saveReset({ ...r, refined: "new" });
      this.armOwed();
    });
    this.lossOwed();
    return reset ? Date.now() : null;
  }

  private rebuildDone(loss: number): boolean {
    if (!this.rows("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_ember_dir_rebuilds'").length) return false;
    return Number(this.rows("SELECT done FROM _ember_dir_rebuilds WHERE loss = ?", loss)[0]?.done ?? 0) === 1;
  }

  /** Records `dir_do_id` as the registry's `root_do_id` for the incarnation (§4.5), after any refinement read of the older one. */
  private async recordIdentity(): Promise<boolean> {
    const db = this.host.registry;
    const rec = this.record();
    const r = this.resetFacts();
    if (db && rec && r?.conservative && r.refined === null && r.reg === undefined) return true;
    if (db && rec) {
      try {
        await db.prepare("UPDATE environments SET root_do_id = ? WHERE project = ? AND env = ? AND dir_incarnation = ?").bind(this.dirDoId, this.host.project, this.host.env, rec.incarnation).run();
      } catch (e) {
        if (!noSchema(e)) {
          console.error("ember: the directory root could not record its identity in the registry (retrying)", e);
          return false;
        }
      }
    }
    this.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'id_owed'");
    return true;
  }

  /**
   * BB5 (2): while a conservative loss is refined `reset` and this root applied no ack of it, the alarm reads the
   * registry's ack every 5 min; an ack found is applied with the stored `ack_fast` of the loss it acknowledges (this one
   * or a newer one), which owes the evidence loss when the ack skipped the wait (a full-wait ack is valid for a reset loss).
   */
  private async pullAck(): Promise<number | null> {
    const db = this.host.registry;
    const r = this.resetFacts();
    const rec = this.record();
    if (!db || !rec || !r?.conservative || r.refined !== "reset" || r.loss === null || Number(this.meta("loss_acked") ?? "0") >= r.loss) return null;
    const now = Date.now();
    if ((r.pullAt ?? 0) > now) return r.pullAt!;
    const k = [this.host.project, this.host.env];
    try {
      const e = await db.prepare("SELECT dir_loss_acked FROM environments WHERE project = ? AND env = ?").bind(...k).first();
      const acked = Number(e?.dir_loss_acked ?? 0);
      if (acked >= r.loss) {
        // The flag of the ack applied, the newest one (it acknowledged this loss too): a fast ack crossing this
        // refined `reset` loss owes the evidence loss through the ack path itself (AA5).
        const row = await db.prepare("SELECT ack_fast FROM dir_losses WHERE project = ? AND env = ? AND incarnation = ? AND loss = ?").bind(...k, rec.incarnation, acked).first();
        const a = this.losses({ ack: { loss: acked, fast: Number(row?.ack_fast ?? 0) === 1 } }, true);
        return a.ok ? null : now + DUTY_RETRY_MS;
      }
    } catch (e) {
      console.error("ember: the directory root could not read the registry's acknowledgement (retrying)", e);
    }
    const at = now + ROOT_ACK_PULL_MS;
    this.saveReset({ ...this.resetFacts()!, pullAt: at });
    return at;
  }

  // ---------------------------------------------------------------- admin reads and losses (§4.4)

  /** An admin read (Y1): never creates the root and never decides; a pending root answers "pending". */
  status(): DirRootStatus {
    return { ...this.rootStatus(), ...(this.db.savedHalfway ? { savedHalfway: this.db.savedHalfway } : {}) };
  }

  private rootStatus(): DirRootStatus {
    if (!this.persisted) return { root: "none" };
    if (this.meta("boot_check") === "pending") {
      const m = this.mismatchFacts();
      return { root: "pending", dirDoId: this.dirDoId, ...(m ? { mismatch: m.message } : {}) };
    }
    const occupied = Number(this.rows("SELECT COUNT(*) AS n FROM _ember_dir_occupancy")[0]?.n ?? 0);
    const record = this.record();
    return { root: "decided", dirDoId: this.dirDoId, record, occupied, state: record ? this.state() : null, losses: this.lossFacts(), restoresLost: this.meta("restores_lost") === "1" };
  }

  /**
   * The loss counters, the newest rows and the references not yet allocated (§4.4); null when the root never held a
   * loss. A root-reset row carries its rebuild, whether it is conservative, and its refinement (5a-8).
   */
  private lossFacts(): DirLossFacts | null {
    const since = this.meta("loss_since");
    const pending = this.owed().map((o) => o.cause);
    if (since === null && !pending.length) return null;
    const rebuilt = new Map<number, boolean>();
    if (this.rows("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_ember_dir_rebuilds'").length) for (const r of this.rows("SELECT loss, done FROM _ember_dir_rebuilds")) rebuilt.set(Number(r.loss), Number(r.done) === 1);
    const reset = this.resetFacts();
    const mine = (cause: string) => cause === `root-reset:${this.dirDoId}` || cause === `root-reset-evidence:${this.dirDoId}`;
    const rows =
      since === null
        ? []
        : this.rows(`SELECT loss, cause, kind, scope, gen, at, deployed_at, ack_fast FROM _ember_dir_losses ORDER BY loss DESC LIMIT ${LOSS_ROWS_MAX}`).map((r): DirLoss => {
            const cause = String(r.cause);
            const loss = Number(r.loss);
            return {
              loss,
              cause,
              kind: r.kind === "legacy" ? "legacy" : "bump",
              scope: String(r.scope),
              gen: r.gen === null ? null : Number(r.gen),
              at: Number(r.at),
              deployedAt: r.deployed_at === null ? null : Number(r.deployed_at),
              ackFast: Number(r.ack_fast) === 1,
              // This root's own reset rows carry their rebuild and refinement. An earlier root's (synced from the
              // registry) is covered by this root's own later reset rebuild over every bucket, when it has one; else its
              // state is unknown here (the CLI refuses to acknowledge it). Departure 6b-8 of docs/design/catalog.md: a
              // root-reset loss's scope is always `all` (`lossOwed`, `allocateInRegistry`), so this root's reset
              // rebuild, keyed by its own loss number in `_ember_dir_rebuilds`, covers every bucket the earlier row did.
              ...(cause.startsWith("bump:") || mine(cause) ? { rebuilt: rebuilt.get(loss) ?? false } : /^root-reset/.test(cause) && reset?.loss != null && reset.loss > loss ? { rebuilt: rebuilt.get(reset.loss) ?? false } : {}),
              ...(reset && reset.cause === cause ? { conservative: reset.conservative, refined: reset.refined } : mine(cause) ? { conservative: false, refined: null } : {}),
            };
          });
    return { since: Number(since ?? "0"), acked: Number(this.meta("loss_acked") ?? "0"), rows, ...(pending.length ? { pending } : {}) };
  }

  /** Whether an unacknowledged loss exists (§4.4), a reference not yet allocated included. */
  private lossy(): boolean {
    const since = this.meta("loss_since");
    return (since !== null && Number(since) > Number(this.meta("loss_acked") ?? "0")) || this.owed().length > 0;
  }

  /**
   * `POST /shards/losses` (§4.4, §15 row 36; unfenced, D-53). Only a root that adopted a `buckets` layout holds losses:
   * a `global` environment's root (restore records only) refuses, so no loss exists there. An admin call: it never
   * runs the boot check (a pending root refuses it).
   * - `record` with `loss`: a loss the registry allocated (the one allocator when `EMBER_REGISTRY` is bound), merged by
   *   its number and cause; `since` rises to it. The same cause under another number, or the number under another
   *   cause, is refused (`loss_conflict`): two allocators never both ran.
   * - `record` without `loss`: the root allocates, idempotently by the cause, **only without `EMBER_REGISTRY`**; with
   *   the registry bound it refuses (`registry_allocates`, F8): the runtime never allocates a loss number then.
   * - `ack`: with the registry bound, the registry's ack (its compare-and-set already ran), merged by maximum with its
   *   stored `fast` (BB5); without it, the ack is this compare-and-set: `acked = L` only where `since = L`, so an ack
   *   racing a newer loss is refused (`loss_newer`). Counters never decrease (I7). An ack that skipped the `2W` wait
   *   of a conservative loss that is now refined `reset` owes the evidence loss in the same transaction (AA5).
   */
  losses(a: DirLossesArgs, registry: boolean): DirAnswer<{ loss?: number; since: number; acked: number }> {
    const bad = (why: string) => refuse("DirectoryMismatch", "bad_request", why);
    if (this.persisted && this.meta("boot_check") === "pending") return this.undecided();
    if (!this.persisted || !this.record()) return refuse("DirectoryMismatch", "not-adopted", "the directory root holds no buckets layout: a global environment records no loss");
    const int = (v: unknown, min: number) => Number.isSafeInteger(v) && (v as number) >= min;
    const since = () => Number(this.meta("loss_since") ?? "0");
    const acked = () => Number(this.meta("loss_acked") ?? "0");
    // Merges by maximum: a counter never moves back (I7).
    const raise = (k: "loss_since" | "loss_acked", v: number) => {
      const cur = this.meta(k);
      if (cur === null || v > Number(cur)) this.setMeta(k, String(Math.max(v, Number(cur ?? "0"))));
    };
    if ("ack" in a && a.ack) {
      const { loss, fast } = a.ack;
      if (!int(loss, 1) || (fast !== undefined && typeof fast !== "boolean")) return bad("ack takes { loss: L ≥ 1, fast?: boolean }");
      let owes = false;
      const out = this.db.transaction(() => {
        this.db.sql.exec(LOSSES_DDL);
        if (!registry) {
          if (acked() >= loss) return { ok: true as const, since: since(), acked: acked() };
          if (since() !== loss) return refuse("DirectoryMismatch", "loss_newer", since() > loss ? `loss ${since()} exists; acknowledge that one` : `no loss ${loss} is recorded (the newest is ${since()})`);
        }
        const was = acked();
        raise("loss_since", loss);
        raise("loss_acked", loss);
        if (acked() === loss) {
          // The flag is kept in the meta too: an ack re-sent before its record reached the root lands on the row when
          // the record arrives (BB5: re-sent as stored, never recomputed).
          this.setMeta("loss_ack_fast", fast === true ? "1" : "0");
          this.db.sql.exec("UPDATE _ember_dir_losses SET ack_fast = ? WHERE loss = ?", fast === true ? 1 : 0, loss);
        }
        // AA5: the ack skipped the wait because the loss was refined `new`; refined `reset` meanwhile, it owes the evidence loss.
        const r = this.resetFacts();
        if (fast === true && r?.conservative && r.refined === "reset" && r.loss !== null && was < r.loss && acked() >= r.loss) {
          this.oweEvidence();
          this.armOwed();
          owes = true;
        }
        return { ok: true as const, since: since(), acked: acked() };
      });
      if (owes) this.lossOwed();
      return out;
    }
    const r = "record" in a ? a.record : null;
    if (!r || typeof r.cause !== "string" || !LOSS_CAUSE.test(r.cause)) return bad("record takes { loss?, cause: flip:|bump:|root-reset:|root-reset-evidence:<id>, kind, scope, gen?, at?, deployedAt? }");
    const kind = r.cause.startsWith("flip:") ? "legacy" : "bump";
    if (r.kind !== kind) return bad(`a ${r.cause.split(":")[0]}: loss is of kind ${kind}`);
    const n = this.record()!.n;
    const scope = typeof r.scope === "string" ? r.scope : "";
    if (scope !== "all" && !(/^(0|[1-9]\d{0,3})(,(0|[1-9]\d{0,3}))*$/.test(scope) && scope.split(",").every((b, i, all) => Number(b) < n && (i === 0 || Number(b) > Number(all[i - 1]))))) return bad(`scope is all or ascending buckets below ${n}`);
    const gen = r.gen ?? null;
    if (kind === "legacy" ? gen !== null : !int(gen, 0)) return bad(kind === "legacy" ? "a legacy loss has no generation" : "a bump loss has a generation ≥ 0");
    if ((r.at !== undefined && !int(r.at, 0)) || (r.deployedAt !== undefined && r.deployedAt !== null && !int(r.deployedAt, 0))) return bad("at and deployedAt are ms");
    if (r.loss !== undefined && !int(r.loss, 1)) return bad("loss is an integer ≥ 1");
    if (r.loss === undefined && registry) return refuse("DirectoryMismatch", "registry_allocates", "EMBER_REGISTRY is bound: the registry allocates loss numbers, the runtime never does (send the registry's number)");
    return this.db.transaction(() => {
      this.db.sql.exec(LOSSES_DDL);
      const byCause = this.rows("SELECT loss FROM _ember_dir_losses WHERE cause = ?", r.cause)[0];
      if (byCause && r.loss !== undefined && Number(byCause.loss) !== r.loss) return refuse("DirectoryMismatch", "loss_conflict", `cause ${r.cause} is loss ${String(byCause.loss)} here, not ${r.loss}`);
      const loss = byCause ? Number(byCause.loss) : (r.loss ?? Math.max(since(), acked()) + 1);
      // A re-sent record carrying the bump's deployment (`reregister` step 4, slice 6a′) completes the row.
      if (byCause && typeof r.deployedAt === "number") this.db.sql.exec("UPDATE _ember_dir_losses SET deployed_at = ? WHERE loss = ? AND deployed_at IS NULL", r.deployedAt, loss);
      if (!byCause) {
        const taken = this.rows("SELECT cause FROM _ember_dir_losses WHERE loss = ?", loss)[0];
        if (taken) return refuse("DirectoryMismatch", "loss_conflict", `loss ${loss} is ${String(taken.cause)} here, not ${r.cause}`);
        const fast = loss === acked() && this.meta("loss_ack_fast") === "1" ? 1 : 0;
        this.db.sql.exec("INSERT INTO _ember_dir_losses (loss, cause, kind, scope, gen, at, deployed_at, ack_fast) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", loss, r.cause, kind, scope, gen, r.at ?? Date.now(), r.deployedAt ?? null, fast);
        // Recording a `bump` loss starts the occupancy rebuild over its scope (§4.3 step 3, §4.5), from the alarm.
        if (kind === "bump") {
          this.db.sql.exec(REBUILDS_DDL);
          this.db.sql.exec("INSERT OR IGNORE INTO _ember_dir_rebuilds (loss, scope) VALUES (?, ?)", loss, scope);
          this.setMeta("rebuild_owed", "1");
          this.arm();
        }
      }
      // The root's own reference of this cause, numbered by whichever allocator recorded it.
      this.numbered(r.cause, loss);
      raise("loss_since", loss);
      if (this.meta("loss_acked") === null) this.setMeta("loss_acked", "0");
      return { ok: true as const, loss, since: since(), acked: acked() };
    });
  }

  /** The record's migration state (§9.1): `closed` from `start` to `open`; a root that stored none is `open`. */
  private state(): DirState {
    return this.meta("dir_state") === "closed" ? "closed" : "open";
  }

  // ---------------------------------------------------------------- `global:main`'s calls (§4.6, §9.1)

  /**
   * `adopt(record, closed?)` (§9.1 step 3, from `global:main`'s `start`): the sticky layout record, adopted in state
   * `closed` when `closed` is set. Idempotent for the same record, and it never closes a record that is `open` (a
   * re-run of `start` after `open` changes nothing); a different record is refused (I7). Unfenced: the migration runs
   * under the registry's plain lock (`dir_op`), which the CLI takes and checks (D-53, D-56); the runtime keeps no fence.
   */
  async adopt(a: { record: DirLayoutRecord; closed?: boolean; rootDoId?: string }): Promise<DirAnswer<{ record: DirLayoutRecord; dirDoId: string; state?: DirState }>> {
    const rec = a.record;
    if (!rec || rec.layout !== "buckets" || !isDirBuckets(rec.n) || !isDirIncarnation(rec.incarnation)) {
      return refuse("DirectoryMismatch", "layout", "adopt needs { layout: 'buckets', n: a power of two in 16..4096, incarnation }");
    }
    const record: DirLayoutRecord = { layout: "buckets", n: rec.n, incarnation: rec.incarnation };
    const no = await this.ready({ by: "global", rootDoId: a.rootDoId, layout: record });
    if (no) return no;
    const mine = this.record();
    if (mine && !sameDirLayout(mine, rec)) return refuse("DirectoryMismatch", "layout", `the root holds n = ${mine.n}, incarnation ${mine.incarnation}: a layout never changes`);
    if (!mine) {
      this.db.transaction(() => {
        this.setMeta("dir_layout", JSON.stringify(record));
        if (a.closed === true) this.setMeta("dir_state", "closed");
        this.setMeta("id_owed", "1");
        this.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'dir_aborted'");
        this.arm();
      });
    }
    return { ok: true, record, dirDoId: this.dirDoId, state: this.state() };
  }

  /**
   * `migrate`'s `open` (§9.1 step 7): the record named by `incarnation` moves to `open` (idempotent). From then on a
   * bucket's next registration hears `open` and the held shards register on their retries.
   */
  async open(a: { incarnation: string; rootDoId?: string }): Promise<DirAnswer<{ record: DirLayoutRecord; dirDoId: string }>> {
    const no = await this.ready({ by: "global", rootDoId: a?.rootDoId });
    if (no) return no;
    const mine = this.record();
    if (!mine || mine.incarnation !== a?.incarnation) return refuse("DirectoryMismatch", "layout", `the root holds ${mine ? `incarnation ${mine.incarnation}` : "no layout"}, not ${String(a?.incarnation)}`);
    if (this.state() === "closed") this.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'dir_state'");
    return { ok: true, record: mine, dirDoId: this.dirDoId };
  }

  /**
   * `migrate --abort`'s step 2 (§9.1 "Abort"): while `closed`, drops the record named by `incarnation`, the occupancy the
   * copy recorded, the sentinels still owed and any loss (only a `flip:` loss recorded before `open` can exist then), so
   * the root is back to "no layout adopted" (the only exception to the record's stickiness). Refused once `open`.
   * Idempotent: no record adopted is the aborted state. A sentinel write in flight is awaited first, so none lands
   * after the CLI deletes the registry's sentinels.
   */
  async abort(a: { incarnation: string; rootDoId?: string }): Promise<DirAnswer<{ aborted: true; dirDoId: string }>> {
    const no = await this.ready({ by: "global", rootDoId: a?.rootDoId });
    if (no) return no;
    const mine = this.record();
    if (!mine) {
      // Aborted already, or this root's storage was lost meanwhile: the tombstone again, so nothing re-adopts it.
      if (isDirIncarnation(a?.incarnation) && this.meta("dir_aborted") === null) this.setMeta("dir_aborted", a.incarnation);
      return { ok: true, aborted: true, dirDoId: this.dirDoId };
    }
    if (mine.incarnation !== a?.incarnation) return refuse("DirectoryMismatch", "layout", `the root holds incarnation ${mine.incarnation}, not ${String(a?.incarnation)}`);
    if (this.state() !== "closed") return refuse("DirectoryMismatch", "open", "the migration is open: there is no rollback to the global layout after open");
    await this.sentinelWrite;
    this.db.transaction(() => {
      this.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k IN ('dir_layout', 'dir_state', 'id_owed')");
      // The tombstone (Gitar on #379): no bucket's call re-adopts the dropped layout; only `adopt` clears it.
      this.setMeta("dir_aborted", mine.incarnation);
      this.db.sql.exec("DELETE FROM _ember_dir_occupancy");
      this.db.sql.exec(SENTINELS_DDL);
      this.db.sql.exec("DELETE FROM _ember_dir_sentinels");
      this.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'sentinels_owed'");
      // A `flip:` loss the CLI recorded before `open` (catalog §9.1 step 7): the catalog never opened, nothing was lost.
      this.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k IN ('loss_since', 'loss_acked', 'loss_ack_fast')");
      this.db.sql.exec(LOSSES_DDL);
      this.db.sql.exec("DELETE FROM _ember_dir_losses");
    });
    return { ok: true, aborted: true, dirDoId: this.dirDoId };
  }

  private sentinelWrite: Promise<void> = Promise.resolve();

  /**
   * The root's alarm (§4.5, §7.3, K12): writes the registry sentinel of each kind it saw occupied for the first time,
   * through `EMBER_REGISTRY`, off every ack path; a failure is retried (1 min doubling to 1 h). Without the binding
   * nothing is written now and nothing is dropped: the owed sentinels wait for the next alarm that has it (a kind's
   * first occupancy arms one). Returns when the next attempt is due (null: none scheduled).
   */
  async alarm(sink: SentinelSink): Promise<number | null> {
    // `sentinels_owed` (meta) says the table exists and holds rows: a root that never owed one reads nothing else.
    if (!this.persisted || this.meta("sentinels_owed") === null) return null;
    const owed = this.rows("SELECT kind, tries FROM _ember_dir_sentinels ORDER BY kind LIMIT 40");
    const done = () => this.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'sentinels_owed'");
    if (!owed.length) {
      this.db.transaction(() => {
        this.db.sql.exec("DELETE FROM _ember_dir_sentinels");
        done();
      });
      return null;
    }
    if (!sink.db) return null;
    const db = sink.db;
    let retry = 0;
    const write = (async () => {
      for (const r of owed) {
        const kind = String(r.kind);
        try {
          await db
            .prepare("INSERT INTO shards (project, env, shard, kind, key, reported_at) VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT (project, env, shard) DO NOTHING")
            .bind(sink.project, sink.env, `${kind}:${SENTINEL_KEY}`, kind, SENTINEL_KEY)
            .run();
          this.db.sql.exec("DELETE FROM _ember_dir_sentinels WHERE kind = ?", kind);
        } catch (e) {
          console.error(`ember: the directory root could not write the registry sentinel of kind ${kind} (retrying)`, e);
          const tries = Number(r.tries) + 1;
          this.db.sql.exec("UPDATE _ember_dir_sentinels SET tries = ? WHERE kind = ?", tries, kind);
          retry = Math.max(retry, Math.min(3_600_000, 60_000 * 2 ** (tries - 1)));
        }
      }
    })();
    this.sentinelWrite = write.catch(() => {});
    await write;
    if (retry) return Date.now() + retry;
    if (this.rows("SELECT 1 FROM _ember_dir_sentinels LIMIT 1").length) return Date.now();
    done();
    return null;
  }

  /**
   * `start`'s first root call (§9.1 step 2): what the lossy decision reads from the root, its restore records (V10)
   * and `restoresLost` (a reset of its storage lost them, §4.5, m3).
   */
  async startCheck(a: { p: number; rootDoId?: string }): Promise<DirAnswer<{ p: number; restores: number; restoresLost: boolean; record: DirLayoutRecord | null; dirDoId: string }>> {
    if (negotiateDirProtocol(a.p) === null) return refuse("DirectoryMismatch", "protocol", `the root serves directory protocols ${DIR_PROTOCOL} and above its floor, not ${String(a.p)}`);
    const no = await this.ready({ by: "global", rootDoId: a.rootDoId });
    if (no) return no;
    // The adopted record too: `open` writes its marker only for the layout the root holds.
    return { ok: true, p: DIR_PROTOCOL, restores: this.restoreCount(), restoresLost: this.meta("restores_lost") === "1", record: this.record(), dirDoId: this.dirDoId };
  }

  private restoreCount(): number {
    if (!this.rows("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_ember_dir_restores'").length) return 0;
    return Number(this.rows("SELECT COUNT(*) AS n FROM _ember_dir_restores")[0]?.n ?? 0);
  }

  /**
   * `restorePrepared(nonce, at)` (§4.6, V10, V13), in both layouts from slice 4a1: `global:main` records a restore it is
   * about to schedule, in this never-restored root, before scheduling it. Inserts `_ember_dir_restores(nonce, at)` (a
   * re-sent call of the same restore inserts nothing) and raises `bcast_floor` to `max(bcast_floor, resyncEpoch + 1)`
   * (which nothing reads since D-72, §8). In the `global` layout the root then exists holding only these rows and its
   * marker, and `global:main`'s calls are the only ones that decide it (Y1, Y10).
   */
  async restorePrepared(a: { nonce: string; at: number; resyncEpoch?: number; rootDoId?: string }): Promise<DirAnswer<{ inserted: boolean; bcastFloor: number; dirDoId: string }>> {
    if (typeof a?.nonce !== "string" || !/^[\w.:-]{1,100}$/.test(a.nonce) || !Number.isSafeInteger(a.at) || a.at < 0) return refuse("DirectoryMismatch", "restore", "restorePrepared takes { nonce, at (ms) }");
    const epoch = Number.isSafeInteger(a.resyncEpoch) && a.resyncEpoch! >= 0 ? a.resyncEpoch! : 0;
    const no = await this.ready({ by: "global", rootDoId: a.rootDoId });
    if (no) return no;
    // §4.6, F6: no restore of `global:main` rolls the legacy table back under a running copy; finish or abort first.
    if (this.record() && this.state() === "closed") return refuse("DirectoryMismatch", "closed", "the shard catalog is migrating (the directory root says closed): finish `ember shards directory migrate` or abort it first");
    return this.db.transaction(() => {
      this.db.sql.exec("CREATE TABLE IF NOT EXISTS _ember_dir_restores (nonce TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID");
      const inserted = this.rows("INSERT OR IGNORE INTO _ember_dir_restores (nonce, at) VALUES (?, ?) RETURNING nonce", a.nonce, a.at).length > 0;
      const floor = Math.max(Number(this.meta("bcast_floor") ?? "0"), epoch + 1);
      if (String(floor) !== this.meta("bcast_floor")) this.setMeta("bcast_floor", String(floor));
      return { ok: true as const, inserted, bcastFloor: floor, dirDoId: this.dirDoId };
    });
  }

  /**
   * The occupancy rebuild (§4.5, slice 6a′), from the alarm: for each owed rebuild, `dirKinds(b)` of its scope buckets
   * in order, each answer's pairs inserted (insert-only, never deleting) with the cursor in one transaction, at most
   * `REBUILD_CALLS_MAX` calls per invocation (EE18). A failed call keeps the cursor and retries in a minute. For a
   * conservative root-reset loss each answer is also the refinement's evidence (Z3, AA5): a bucket remembering another
   * identity, or holding pairs with none. Returns when the next step is due (null: nothing owed).
   */
  async rebuildStep(kinds: RootHost["kinds"] = (b) => this.host.kinds(b)): Promise<number | null> {
    if (!this.persisted || this.meta("rebuild_owed") === null) return null;
    const n = this.record()?.n ?? 0;
    let calls = 0;
    for (const r of this.rows("SELECT loss, scope, next FROM _ember_dir_rebuilds WHERE done = 0 ORDER BY loss")) {
      const scope = String(r.scope) === "all" ? Array.from({ length: n }, (_, b) => b) : String(r.scope).split(",").map(Number);
      for (let i = Number(r.next); i < scope.length; i++) {
        if (calls++ >= REBUILD_CALLS_MAX) return Date.now();
        const b = scope[i]!;
        const ans = await kinds(b).catch((e: unknown) => {
          console.error(`ember: the directory root's occupancy rebuild could not read bucket ${b} (retrying)`, e);
          return null;
        });
        if (!ans?.ok) return Date.now() + REBUILD_RETRY_MS;
        this.db.transaction(() => {
          for (const [ns, grp] of ans.pairs) if (DIR_NAMESPACES.has(ns) && typeof grp === "string" && grp) this.insertPair(ns, grp, b);
          this.db.sql.exec("UPDATE _ember_dir_rebuilds SET next = ?, done = ? WHERE loss = ?", i + 1, i + 1 >= scope.length ? 1 : 0, Number(r.loss));
          const reset = this.resetFacts();
          if (reset?.conservative && reset.refined === null && reset.loss === Number(r.loss) && reset.ev !== "reset") {
            const id = typeof ans.rootDoId === "string" && ans.rootDoId ? ans.rootDoId : null;
            const ev = id !== null && id !== this.dirDoId ? "reset" : id === null && ans.pairs.length > 0 ? "unknown" : null;
            if (ev) this.saveReset({ ...reset, ev });
          }
        });
      }
      if (scope.length === 0) this.db.sql.exec("UPDATE _ember_dir_rebuilds SET done = 1 WHERE loss = ?", Number(r.loss));
    }
    // A loss recorded while a bucket call was in flight (the input gate opens on the RPC) queued a rebuild this pass
    // never read: the marker stays and the next invocation runs it (Gitar r4851941469).
    if (this.rows("SELECT 1 FROM _ember_dir_rebuilds WHERE done = 0 LIMIT 1").length) return Date.now();
    this.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'rebuild_owed'");
    return null;
  }

  /** Inserts one occupancy triple (insert-only), inside the caller's transaction. A kind's first owes its registry sentinel (K12), written by the alarm. */
  private insertPair(ns: string, grp: string, b: number): void {
    // Read first: a pair the root has, as in every re-assertion, issues no write and opens no guard.
    if (this.rows("SELECT 1 FROM _ember_dir_occupancy WHERE ns = ? AND grp = ? AND bucket = ?", ns, grp, b).length) return;
    const first = ns === SHARDS && !this.rows("SELECT 1 FROM _ember_dir_occupancy WHERE ns = ? AND grp = ? LIMIT 1", ns, grp).length;
    this.db.sql.exec("INSERT OR IGNORE INTO _ember_dir_occupancy (ns, grp, bucket) VALUES (?, ?, ?)", ns, grp, b);
    if (!first) return;
    this.db.sql.exec(SENTINELS_DDL);
    this.db.sql.exec("INSERT OR IGNORE INTO _ember_dir_sentinels (kind) VALUES (?)", grp);
    this.setMeta("sentinels_owed", "1");
    this.arm();
  }

  // ---------------------------------------------------------------- the buckets' and the readers' calls (§4.5, §6.1)

  /**
   * `dirOccupy` (§4.5): a bucket's first contact for its pairs, or its re-assertion once per boot (V1): inserts the pairs
   * of bucket `b` (insert-only), answers the record and `dir_do_id`. A deciding call (its remembered `root_do_id` is
   * the boot check's rule 1 and m2's evidence).
   */
  async occupy(a: DirOccupyArgs): Promise<DirOccupied> {
    if (negotiateDirProtocol(a.p) === null) return refuse("DirectoryMismatch", "protocol", `the root serves directory protocols ${DIR_PROTOCOL} and above its floor, not ${String(a.p)}`);
    if (!Array.isArray(a.pairs) || !a.pairs.every((x) => Array.isArray(x) && DIR_NAMESPACES.has(x[0]) && typeof x[1] === "string" && x[1].length > 0)) {
      return refuse("DirectoryMismatch", "pairs", "dirOccupy takes [namespace, group] pairs of a known namespace");
    }
    const layout = a.layout !== undefined && isDirBuckets(a.layout?.n) && isDirIncarnation(a.layout?.incarnation) ? a.layout : undefined;
    const no = await this.ready({ by: "bucket", rootDoId: typeof a.rootDoId === "string" ? a.rootDoId : undefined, layout, held: a.held === true && a.pairs.length > 0 });
    if (no) return no;
    const rec = this.record();
    if (!rec) return { ok: true, adopted: false, p: DIR_PROTOCOL, dirDoId: this.dirDoId };
    if (!Number.isInteger(a.b) || a.b < 0 || a.b >= rec.n) return refuse("DirectoryMismatch", "bucket", `bucket ${String(a.b)} is outside 0..${rec.n - 1}`);
    if (a.layout !== undefined && !sameDirLayout(rec, { layout: "buckets", n: a.layout?.n, incarnation: a.layout?.incarnation })) {
      return refuse("DirectoryMismatch", "layout", `the root holds n = ${rec.n}, incarnation ${rec.incarnation}; the bucket's caller sent n = ${String(a.layout?.n)}, incarnation ${String(a.layout?.incarnation)}`);
    }
    this.db.transaction(() => {
      for (const [ns, grp] of a.pairs) this.insertPair(ns, grp, a.b);
    });
    return { ok: true, adopted: true, p: DIR_PROTOCOL, record: rec, dirDoId: this.dirDoId, state: this.state() };
  }

  /** Private first-enrollment diagnostic. A deciding read can initialize or
   * recover a root. Inspection must instead refuse any uncertain history. */
  rangeOccupancy(kind: string) {
    return this.db.transaction(() => {
      if (!this.persisted || this.db.savedHalfway || this.rows(GUARD_READ)[0]?.open !== null ||
          isSavedHalfway(this.db.sql) || this.meta("rt_schema") !== DIR_MARKER || this.meta("dir_role") !== "root" ||
          this.meta("boot_check") !== "done" || this.meta("dir_state") !== null ||
          this.rows(`SELECT 1 FROM _ember_rt_meta WHERE k IN ('dir_mismatch','loss_since','loss_acked','reset_loss',
            'evidence_loss','restores_lost','rebuild_owed') LIMIT 1`).length)
        throw new Error("Uncertain range inventory root");
      const record = this.record(), id = this.dirDoId;
      if (!record || !id || !isValidShardName(kind + ":a")) throw new Error("Invalid range inventory root");
      const buckets = this.rows("SELECT bucket FROM _ember_dir_occupancy WHERE ns = ? AND grp = ? ORDER BY bucket LIMIT ?",
        SHARDS, kind, DIR_MAX_BUCKETS + 1).map(({ bucket }) => {
          if (typeof bucket !== "number") throw new Error("Invalid range occupancy");
          return bucket;
        });
      return { id, record, kind, buckets };
    });
  }

  /**
   * `dirOccupancy` (§4.5, §6.1): one uncached read per reader page. The reader carries the `buckets` record it knows
   * (so it is a deciding caller, without an identity: rules 2 to 4 decide); a different record, or none adopted, is
   * refused.
   */
  async occupancy(a: { p: number; record: DirLayoutRecord; ns: string; grp?: string; losses?: boolean }): Promise<DirOccupancyAnswer> {
    if (negotiateDirProtocol(a.p) === null) return refuse("DirectoryMismatch", "protocol", `the root serves directory protocols ${DIR_PROTOCOL} and above its floor, not ${String(a.p)}`);
    if (!DIR_NAMESPACES.has(a.ns) || (a.grp !== undefined && (typeof a.grp !== "string" || a.grp.length === 0))) return refuse("DirectoryMismatch", "namespace", "dirOccupancy takes a known namespace and, optionally, a group");
    if (!a.record || a.record.layout !== "buckets" || !isDirBuckets(a.record.n) || !isDirIncarnation(a.record.incarnation)) return refuse("DirectoryMismatch", "layout", "dirOccupancy needs the reader's buckets record");
    const no = await this.ready({ by: "reader", layout: a.record });
    if (no) return no;
    const rec = this.record();
    if (!rec) return refuse("DirectoryMismatch", "not-adopted", "the directory root has adopted no layout");
    if (!sameDirLayout(rec, a.record)) return refuse("DirectoryMismatch", "layout", `the root holds n = ${rec.n}, incarnation ${rec.incarnation}`);
    const rows =
      a.grp === undefined
        ? this.rows("SELECT ns, grp, bucket FROM _ember_dir_occupancy WHERE ns = ? ORDER BY grp, bucket", a.ns)
        : this.rows("SELECT ns, grp, bucket FROM _ember_dir_occupancy WHERE ns = ? AND grp = ? ORDER BY bucket", a.ns, a.grp);
    // The admin reader's loss facts (§6.1, §4.4): asked only by `GET /shards`; `ctx.shards` never reads them.
    return { ok: true, p: DIR_PROTOCOL, record: rec, dirDoId: this.dirDoId, buckets: rows.map((r) => [String(r.ns), String(r.grp), Number(r.bucket)]), ...(a.losses === true && this.lossy() ? { lossy: true as const } : {}), ...(a.losses === true && this.meta("loss_since") !== null ? { lost: true as const } : {}) };
  }

  /**
   * The occupancy cross-check (§4.5, V1; `GET /shards/buckets?check=occupancy`, admin level 32): of the pairs each bucket
   * holds, those the root lacks, inserted (insert-only). An admin call: it never runs the boot check, and a root that
   * is not decided, or holds no layout, refuses.
   */
  repair(items: Array<{ b: number; pairs: Array<[string, string]> }>): DirAnswer<{ missing: Array<[string, string, number]> }> {
    if (!this.persisted) return refuse("DirectoryMismatch", "none", "the directory root does not exist");
    if (this.meta("boot_check") === "pending") return this.undecided();
    const rec = this.record();
    if (!rec) return refuse("DirectoryMismatch", "not-adopted", "the directory root holds no buckets layout");
    const ok = Array.isArray(items) && items.every((x) => Number.isInteger(x?.b) && x.b >= 0 && x.b < rec.n && Array.isArray(x?.pairs) && x.pairs.every((p) => Array.isArray(p) && DIR_NAMESPACES.has(p[0]) && typeof p[1] === "string" && p[1].length > 0));
    if (!ok) return refuse("DirectoryMismatch", "pairs", `the cross-check takes { b < ${rec.n}, pairs: [namespace, group][] } per bucket`);
    // The answer is the committed transaction's own (a rollback throws out of here, and reports nothing).
    const missing = this.db.transaction(() => {
      const found: Array<[string, string, number]> = [];
      for (const { b, pairs } of items) {
        for (const [ns, grp] of pairs) {
          if (this.rows("SELECT 1 FROM _ember_dir_occupancy WHERE ns = ? AND grp = ? AND bucket = ?", ns, grp, b).length) continue;
          found.push([ns, grp, b]);
          this.insertPair(ns, grp, b);
        }
      }
      return found;
    });
    return { ok: true, missing };
  }
}

/** `dirOccupancy`'s answer (§6.1): the occupied `[ns, grp, bucket]` triples; `lossy` when asked and an unacknowledged loss exists; `lost` when asked and any was ever recorded (an acknowledged one may still hide a shard that has not booted since). */
export type DirOccupancyAnswer = DirAnswer<{ p: number; record: DirLayoutRecord; dirDoId: string; buckets: Array<[string, string, number]>; lossy?: true; lost?: true }>;

/** The directory object for `role` (a bucket runs its first transaction now, a root on its first deciding call). */
export function openDirectory(storage: DurableObjectStorage, role: Exclude<DirRole, { kind: "gidx" }>, persisted: boolean, callRoot: OccupyCall, host: RootHost): DirBucket | DirRoot {
  return role.kind === "root" ? new DirRoot(storage, role, persisted, host) : new DirBucket(storage, role, persisted, callRoot);
}
