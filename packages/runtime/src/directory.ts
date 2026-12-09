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
import { isValidShardName } from "./config.ts";
import { Admission, shedRecord, watchFire, watchStart, watchTouch, WATCH_PERIOD_MS, type AdmitClass, type ShedRow } from "./directory-recovery.ts";

/** The root's instance name, and each bucket's (`b` decimal, unpadded). */
export const DIR_ROOT = "_dir:root";
export const dirName = (b: number): string => `_dir:${b}`;
/** `_ember_rt_meta.rt_schema` of a directory DO: non-numeric, so pre-bucket code refuses it before any DDL (§2.1). */
export const DIR_MARKER = "dir";
/** The namespaces of catalog §3; slice 1 serves `shards` (the catalog) and records occupancy for any of them. */
export const DIR_NAMESPACES: ReadonlySet<string> = new Set(["shards", "gidx", "proj"]);
const SHARDS = "shards";
/** Largest page a bucket answers, and the largest import batch it takes in one call. */
export const DIR_PAGE_MAX = 1000;
export const DIR_IMPORT_MAX = 2000;

declare const __EMBER_DIR_TEST__: boolean | undefined;

/**
 * The slice-2/4 test flag (catalog §13, W24): a Vitest build-time constant (`define` in this package's
 * vitest.config.ts), never a Worker var or secret, so no deployed Worker carries it. Off, every path of slices 2 and 4
 * is inert: the layout secret is ignored (II5, as without bucket support), no shard calls a bucket, and `global:main`'s
 * migration RPCs (`start`, the copy) refuse.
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
  /** A registration attempt's deadline in place of `GATE_ATTEMPT_MS` (a hung RPC, §5). */
  attemptMs?: number | undefined;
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
} = {};

/** The directory's clock (slice 6a′): `dirTest.now` under the test flag, else `Date.now()`. */
export const dirNow = (): number => (DIR_TEST_FLAG && dirTest.now ? dirTest.now() : Date.now());
/** The directory's jitter source: `dirTest.random` under the test flag, else `Math.random()`. */
export const dirRandom = (): number => (DIR_TEST_FLAG && dirTest.random ? dirTest.random() : Math.random());

/** `EMBER_DIR_GEN` (catalog §4.3, slice 6a′): null without the flag, without the secret, or unreadable (generation 0). */
export function dirGenOf(env: object): DirGen | null {
  if (!DIR_TEST_FLAG) return null;
  const p = parseDirGen(dirTest.gen ?? (env as { EMBER_DIR_GEN?: unknown }).EMBER_DIR_GEN);
  return p && "gen" in p ? p.gen : null;
}

/** A page of `global:main`'s legacy catalog (`shardDirectory`, `legacyPage`): the `global` layout's catalog. */
export interface LegacyDirectoryPage {
  shards: Array<{ shard: string; kind: string; key: string; registeredAt: number }>;
  next: string | null;
}

/** The layout a runtime knows from its secret (catalog §4.2): null without the flag, without a secret, or malformed. */
export function dirLayoutOf(env: object): DirLayout | null {
  if (!DIR_TEST_FLAG) return null;
  const p = parseDirLayout(dirTest.layout ?? (env as { EMBER_DIR_LAYOUT?: unknown }).EMBER_DIR_LAYOUT);
  return p && "layout" in p ? p.layout : null;
}

export type DirRole = { kind: "bucket"; b: number } | { kind: "root" };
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
function bucketIn(v: string | undefined, prefix: string): DirRole | null {
  const m = v === undefined || !v.startsWith(prefix) ? null : /^(0|[1-9]\d{0,3})$/.exec(v.slice(prefix.length));
  const b = m ? Number(m[1]) : NaN;
  return isBucketNumber(b) ? { kind: "bucket", b } : null;
}

/** The role a `_dir:` name gives (`_dir:root`, `_dir:<b>` with `b` decimal, unpadded and below 4096), else null. */
export function dirRoleOfName(name: string | undefined): DirRole | null {
  return name === DIR_ROOT ? { kind: "root" } : bucketIn(name, "_dir:");
}

/** `dir_role` as persisted (`bucket:<b>` or `root`). */
const roleText = (r: DirRole): string => (r.kind === "root" ? "root" : `bucket:${r.b}`);
function roleOfText(v: string | undefined): DirRole | null {
  return v === "root" ? { kind: "root" } : bucketIn(v, "bucket:");
}

export const sameRole = (a: DirRole, b: DirRole): boolean => a.kind === b.kind && (a.kind === "root" || a.b === (b as { b: number }).b);

/**
 * The role decided at boot (catalog §2.1), from the stored `_ember_rt_meta` (null: none) and `ctx.id.name`:
 * 1. the marker → the persisted `dir_role` (a marker without a valid one throws: nothing may run there);
 * 2. no runtime tables and a `_dir:` name → that role (a bucket persists it at once, an empty root on its first
 *    deciding call, Y1);
 * 3. no name and empty storage → `"deferred"`: the first call says which role it is;
 * 4. otherwise null: an app shard, today's boot.
 */
export function directoryRoleAtBoot(stored: Map<string, string> | null, name: string | undefined): { role: DirRole; persisted: boolean } | "deferred" | null {
  if (stored?.get("rt_schema") === DIR_MARKER) {
    const role = roleOfText(stored.get("dir_role"));
    if (!role) throw new Error(`ember: directory object with an unreadable dir_role (${String(stored.get("dir_role"))})`);
    return { role, persisted: true };
  }
  if (stored?.has("rt_schema")) return null;
  const role = dirRoleOfName(name);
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
  /** A `bump:` loss's occupancy rebuild finished (slice 6a′; root-reset losses report it from 6b′). */
  rebuilt?: boolean;
}

/** The loss counters and rows (§4.4): the directory is lossy while `since > acked`. */
export interface DirLossFacts {
  since: number;
  acked: number;
  rows: DirLoss[];
}

/** `POST /shards/losses`'s body (§4.4, §15 row 36): one loss record, or one ack. */
export type DirLossesArgs = { record: { loss?: number; cause: string; kind: string; scope: string; gen?: number | null; at?: number; deployedAt?: number | null } } | { ack: { loss: number; fast?: boolean } };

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
abstract class DirectoryObject {
  constructor(
    protected readonly storage: DurableObjectStorage,
    readonly role: DirRole,
    protected persisted: boolean,
  ) {}

  protected rows(sql: string, ...args: SqlStorageValue[]): Row[] {
    return this.storage.sql.exec(sql, ...args).toArray();
  }
  protected meta(k: string): string | null {
    const v = this.rows("SELECT v FROM _ember_rt_meta WHERE k = ?", k)[0]?.v;
    return typeof v === "string" ? v : null;
  }
  protected setMeta(k: string, v: string): void {
    this.storage.sql.exec("INSERT INTO _ember_rt_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, v);
  }
  protected record(): DirLayoutRecord | null {
    const v = this.meta("dir_layout");
    return v ? (JSON.parse(v) as DirLayoutRecord) : null;
  }

  /** The first transaction (§2.1): the marker, `dir_role`, then the role's tables (and `extra`, the root's identity). */
  protected firstTransaction(ddl: readonly string[], extra?: () => void): void {
    if (this.persisted) return;
    this.storage.transactionSync(() => {
      this.storage.sql.exec(META_DDL);
      this.setMeta("rt_schema", DIR_MARKER);
      this.setMeta("dir_role", roleText(this.role));
      for (const s of ddl) this.storage.sql.exec(s);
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
}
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
}

/** The `{ registeredAt, gen, p, layout }` of catalog §5. */
export interface DirRegistered {
  registeredAt: number;
  gen: number;
  p: number;
  layout: DirLayoutRecord;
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
}

export class DirBucket extends DirectoryObject {
  /** Single flight per (ns, grp) (V8): the root's first contact in flight, or done, for this instance. */
  private readonly occupying = new Map<string, Promise<DirOccupied>>();
  /** Admission control (§2, V16; slice 6a′). */
  private readonly admission = new Admission();
  /** When this instance last heard `closed` from the root (0: never): a refusal before +1 s asks nothing (§9.1). */
  private closedAt = 0;

  constructor(
    storage: DurableObjectStorage,
    role: { kind: "bucket"; b: number },
    persisted: boolean,
    private readonly callRoot: OccupyCall,
  ) {
    super(storage, role, persisted);
    // A bucket is persisted before anything else runs (§2.1): its first transaction runs at boot.
    this.firstTransaction(BUCKET_DDL);
    if (DIR_TEST_FLAG) this.storage.sql.exec(SHED_DDL);
  }

  /** Admission (V16) of a call that is neither a registration nor an import: reads and fences are counted, never shed. */
  private admitted(cls: AdmitClass): void {
    if (DIR_TEST_FLAG) this.admission.admit(cls, dirNow(), 0);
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
    this.storage.sql.exec(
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

  /** A shed, `late` or failed re-registration of `gen` (m10, CR3, DD9): the record, in its own transaction unless inside one. */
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
    if (!DIR_TEST_FLAG) return null;
    const prev = Number(this.meta("dir_boot_gen") ?? "0");
    if (need < 1 && prev < 1 && !this.rows("SELECT 1 FROM _ember_dir_shed LIMIT 1").length) return null;
    this.storage.transactionSync(() => {
      this.touchWatches(now);
      const r = need >= 1 ? (this.shedRows("WHERE gen = ?", need)[0] ?? null) : null;
      if (need >= 1 && (r === null || prev < need)) this.putShed(watchStart(r, need, now));
      if (String(need) !== this.meta("dir_boot_gen")) this.setMeta("dir_boot_gen", String(need));
    });
    return this.watchAlarmAt(now);
  }

  /** The watch's alarm firing (DD1, EE10): each running watch's gap check, then its stop check. Returns the next firing. */
  fireWatch(now: number, wMs: number): number | null {
    if (!DIR_TEST_FLAG) return null;
    this.storage.transactionSync(() => {
      for (const r of this.shedRows("WHERE watch = 'running'")) this.putShed(watchFire(r, now, wMs));
    });
    return this.watchAlarmAt(now);
  }

  /**
   * `GET /shards/buckets` (§6.2, DD9, EE9): this bucket's counts and shed records. Not read-only: each generation of
   * `gens` (the unacknowledged bumps whose scope holds this bucket) with no row starts its watch, and with `t0` (the
   * progress read of `ack-loss`) a stopped watch that started before `t0` restarts. `need`: the generation the
   * bucket's secret carries. Returns the status and when the watch's alarm should fire.
   */
  status(a: { gens: readonly number[]; t0: number | null; need: number }, now: number): { status: DirBucketStatus; alarmAt: number | null } {
    this.storage.transactionSync(() => {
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
        bytes: this.storage.sql.databaseSize,
        shed: this.shedRows(),
      },
      alarmAt: this.watchAlarmAt(now),
    };
  }

  get b(): number {
    return (this.role as { b: number }).b;
  }

  /**
   * Protocol, route and layout checks shared by the writes and the page (catalog §4.1, I3). The common protocol must be
   * at or above the floor; the answer carries the bucket's own (`DIR_PROTOCOL`), and the caller uses the lower one.
   */
  private check(a: DirLayoutArgs, shards: readonly string[]): DirRefusal | null {
    if (negotiateDirProtocol(a.p) === null) return refuse("DirectoryMismatch", "protocol", `bucket ${this.b} serves directory protocols ${DIR_PROTOCOL} and above its floor, not ${String(a.p)}`);
    if (!isDirBuckets(a.n) || !isDirIncarnation(a.incarnation)) return refuse("DirectoryMismatch", "layout", "a directory call needs a valid n and incarnation");
    // Checked even with no row to route (an empty import, a page): a bucket outside the caller's layout holds nothing of it.
    if (this.b >= a.n) return refuse("DirectoryMismatch", "bucket", `bucket ${this.b} is not a bucket of a layout with n = ${a.n}`);
    for (const s of shards) {
      if (typeof s !== "string" || !isValidShardName(s)) return refuse("DirectoryMismatch", "shard", `not a shard name: ${JSON.stringify(s)}`);
      // `global:main` is never in the catalog (`list("global")` answers it without one; today's registerInDirectory refuses it too).
      if (s === REPLICATED_SOURCE) return refuse("DirectoryMismatch", "shard", `${REPLICATED_SOURCE} is not registered in the catalog`);
      if (bucketOf(s, a.n) !== this.b) return refuse("DirectoryMismatch", "route", `${s} belongs to bucket ${bucketOf(s, a.n)} at n = ${a.n}, not ${this.b}`);
    }
    const mine = this.record();
    if (mine && !sameDirLayout(mine, { layout: "buckets", n: a.n, incarnation: a.incarnation })) {
      return refuse("DirectoryMismatch", "layout", `bucket ${this.b} holds n = ${mine.n}, incarnation ${mine.incarnation}; the caller sent n = ${a.n}, incarnation ${a.incarnation}`);
    }
    return null;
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
    } else if (this.meta("dir_state") !== null) this.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'dir_state'");
  }

  /**
   * The pause of catalog §9.1 step 3 (≈ 30 lines): while the root says `closed`, a registration is refused
   * (`DirectoryClosed`, retryable) and counted (`dir_held`). A bucket learns the state from `dirOccupy`'s answers; one
   * that holds `closed` asks the root again at most once per second (an empty `dirOccupy`), so `open` reaches it at the
   * next registration after it. Null: registrations are open.
   */
  private async closedRefusal(acks: readonly Occupied[], a: DirLayoutArgs): Promise<DirRefusal | null> {
    let closed = acks.some((x) => x.state === "closed");
    if (closed) this.storage.transactionSync(() => this.noteState("closed"));
    else if (!acks.length && this.meta("dir_state") === "closed") {
      closed = true;
      if (Date.now() - this.closedAt >= DIR_CLOSED_REASK_MS) {
        // At most once per second whatever the answer; one the bucket cannot read (an unreachable root, another layout,
        // no record) keeps the stored `closed`: the registration is refused as retryable, as it was before the re-ask.
        this.closedAt = Date.now();
        const ans = await this.callRoot({ p: DIR_PROTOCOL, b: this.b, pairs: [], layout: { n: a.n, incarnation: a.incarnation } }).catch(() => null);
        if (ans?.ok && ans.adopted && sameDirLayout(ans.record, { layout: "buckets", n: a.n, incarnation: a.incarnation })) {
          closed = ans.state === "closed";
          this.storage.transactionSync(() => this.noteState(closed ? "closed" : "open"));
        }
      }
    }
    return closed ? this.held() : null;
  }

  /** A registration refused while closed, counted (`dir_held`). */
  private held(): DirRefusal {
    this.storage.transactionSync(() => this.setMeta("dir_held", String(Number(this.meta("dir_held") ?? "0") + 1)));
    return refuse("DirectoryClosed", "closed", `bucket ${this.b}: the shard catalog is migrating (registrations are paused until \`ember shards directory migrate\` opens them); retry`);
  }

  /**
   * `migrate --abort` (catalog §9.1 "Abort", #351 B1/M2): once the root holds no layout, the bucket drops everything an
   * aborted copy wrote (its rows, counters, held groups and adopted record), so a re-run starts from empty buckets and
   * may take another n and incarnation. Refused while the root holds a layout, or when a row came from a registration
   * (a bucketed environment whose root lost its storage, §4.5: never this path). Idempotent.
   */
  async wipe(): Promise<DirAnswer<{ wiped: number }>> {
    if (!DIR_TEST_FLAG) return refuse("DirectoryMismatch", "protocol", "this runtime's buckets take no migration abort");
    const ans = await this.callRoot({ p: DIR_PROTOCOL, b: this.b, pairs: [] }).catch(() => null);
    if (!ans?.ok || ans.adopted) return refuse("DirectoryMismatch", "adopted", `bucket ${this.b}: the directory root ${ans?.ok ? "holds a layout" : "could not be read"}: abort the root first`);
    if (Number(this.rows("SELECT n FROM _ember_dir_origin_counts WHERE origin = 'shard'")[0]?.n ?? 0) > 0) return refuse("DirectoryMismatch", "registered", `bucket ${this.b} holds registered shards: it is not an aborted migration's`);
    const wiped = Number(this.rows("SELECT COUNT(*) AS n FROM _ember_dir_shards")[0]?.n ?? 0);
    this.storage.transactionSync(() => {
      for (const t of ["_ember_dir_shards", "_ember_dir_schemas", "_ember_dir_stats", "_ember_dir_schema_counts", "_ember_dir_gen_counts", "_ember_dir_origin_counts", "_ember_dir_kinds"]) this.storage.sql.exec(`DELETE FROM ${t}`);
      this.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k IN ('dir_layout', 'dir_state', 'root_do_id', 'dir_held')");
    });
    this.occupying.clear();
    this.closedAt = 0;
    return { ok: true, wiped };
  }

  /** `count(table, key) += d`, the row deleted when it reaches 0 (the counters hold only values some row has). */
  private bump(table: "_ember_dir_gen_counts" | "_ember_dir_origin_counts", col: "gen" | "origin", v: SqlStorageValue, d: number): void {
    this.storage.sql.exec(`INSERT INTO ${table} (${col}, n) VALUES (?, ?) ON CONFLICT (${col}) DO UPDATE SET n = n + excluded.n`, v, d);
    if (d < 0) this.storage.sql.exec(`DELETE FROM ${table} WHERE ${col} = ? AND n <= 0`, v);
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
      this.storage.sql.exec("INSERT INTO _ember_dir_shards (kind, key, registered_at, gen, origin, malformed) VALUES (?, ?, ?, ?, ?, ?)", kind, key, at, gen, origin, malformed);
      this.storage.sql.exec(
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
      this.storage.sql.exec("UPDATE _ember_dir_shards SET registered_at = ?, gen = ?, origin = ?, malformed = ? WHERE kind = ? AND key = ?", next.at, next.gen, next.origin, next.malformed, kind, key);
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
    for (const k of new Set(kinds)) this.storage.sql.exec("INSERT OR IGNORE INTO _ember_dir_kinds (ns, grp, at) VALUES (?, ?, ?)", SHARDS, k, now);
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
    const gen = Number.isSafeInteger(a.gen) && a.gen! >= 0 ? a.gen! : 0;
    if (!DIR_TEST_FLAG) return this.registerAdmitted(a, gen, false);
    const now = dirNow();
    // A re-registration (a bump's, a legacy shard's): a row that exists, or a registered shard saying so (`rereg`: the
    // bucket lost its row, which is what a bump recovers). Neither: a first registration (the gate's, EE17).
    const rereg = a.rereg === true || this.rows("SELECT 1 FROM _ember_dir_shards WHERE kind = ? AND key = ?", ...canonicalId(a.shard)).length > 0;
    const watched = rereg && gen >= 1;
    this.storage.transactionSync(() => this.touchWatches(now));
    const wait = this.admission.admit(rereg ? "rereg" : "first", now, dirRandom());
    if (wait !== null) {
      if (watched) this.storage.transactionSync(() => this.recordShed(gen, now));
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

  /** A failed re-registration that reached this code (DD9): recorded best-effort in its own transaction, a failure ignored. */
  private failureSeen(gen: number): void {
    try {
      this.storage.transactionSync(() => this.recordShed(gen, dirNow()));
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
    const now = DIR_TEST_FLAG ? dirNow() : Date.now();
    const r = this.storage.transactionSync(() => {
      this.commitOccupied(acks);
      this.holdKinds([kind], now);
      // A late re-registration (CR3) counts exactly like a shed, in the registration's transaction.
      if (watched && a.late === true) this.recordShed(gen, now);
      return this.upsert(a.shard, now, gen, "shard");
    });
    return { ok: true, registeredAt: r.registeredAt, gen: r.gen, p: DIR_PROTOCOL, layout: this.record()! };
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
    if (DIR_TEST_FLAG) {
      const wait = this.admission.admit("import", dirNow(), dirRandom());
      if (wait !== null) return { ...refuse("DirectoryBusy", "admission", `bucket ${this.b} is above its import threshold; retry in ${wait} ms`), retryAfterMs: wait };
    }
    const kinds = a.rows.map((r) => r.shard.slice(0, r.shard.indexOf(":")));
    const acks = await this.occupyAll(a, kinds);
    if (!Array.isArray(acks)) return acks;
    const now = Date.now();
    let inserted = 0;
    this.storage.transactionSync(() => {
      this.commitOccupied(acks);
      this.holdKinds(kinds, now);
      for (const r of a.rows) if (this.upsert(r.shard, r.registeredAt, 0, "legacy").inserted) inserted++;
    });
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
      this.rows("SELECT kind, key, registered_at, gen, origin, malformed FROM _ember_dir_shards WHERE kind = ? AND key > ? ORDER BY key LIMIT ?", kind, from, n);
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
    return { ok: true, p: DIR_PROTOCOL, rows: rows.slice(0, limit).map(toRow), more };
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
    for (const r of this.storage.sql.exec("SELECT kind, key, registered_at FROM _ember_dir_shards")) h.add({ shard: `${String(r.kind)}:${String(r.key)}`, registeredAt: Number(r.registered_at) });
    const kinds = this.rows("SELECT grp FROM _ember_dir_kinds WHERE ns = ? ORDER BY grp", SHARDS).map((r) => String(r.grp));
    return { ok: true, count: h.count, sum: h.sum, held: Number(this.meta("dir_held") ?? "0"), kinds, state: this.meta("dir_state") === "closed" ? "closed" : "open" };
  }

  /** `dirKinds(b)` (§2, V7): the (namespace, group) pairs this bucket holds. */
  kinds(): DirAnswer<{ pairs: Array<[string, string]> }> {
    return { ok: true, pairs: this.rows("SELECT ns, grp FROM _ember_dir_kinds ORDER BY ns, grp").map((r) => [String(r.ns), String(r.grp)]) };
  }
}

/** A shard name's catalog identity (§2): `(kind, key)` of its `toWellFormed()` form. */
export function canonicalId(shard: string): [string, string] {
  const canon = wellFormed(shard);
  const colon = canon.indexOf(":");
  return [canon.slice(0, colon), canon.slice(colon + 1)];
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
  /** The root identity the bucket remembers (compared with `dir_do_id` from slice 6b, §4.5). */
  rootDoId?: string;
}

/**
 * The root's admin read (§4.5, Y1): "no root" for empty storage, nothing written. `state` is the record's (§9.1);
 * `losses` (slice 5a′, where `migrate` is served) the loss counters and rows, null when the root never held a loss.
 */
export type DirRootStatus = { root: "none" } | { root: "decided"; dirDoId: string; record: DirLayoutRecord | null; occupied: number; state?: DirState | null; losses?: DirLossFacts | null };

export class DirRoot extends DirectoryObject {
  /**
   * The first transaction runs only for a deciding caller (§4.5, Y1): `adopt`, `dirOccupy` and a reader's
   * `dirOccupancy`. Slice-1 roots write no `boot_check`: they are decided by construction (Y2).
   */
  private decide(): void {
    this.firstTransaction(ROOT_DDL, () => this.setMeta("dir_do_id", crypto.randomUUID()));
  }

  private get dirDoId(): string {
    return this.meta("dir_do_id")!;
  }

  /** An admin read: never creates the root (Y1). */
  status(): DirRootStatus {
    if (!this.persisted) return { root: "none" };
    const occupied = Number(this.rows("SELECT COUNT(*) AS n FROM _ember_dir_occupancy")[0]?.n ?? 0);
    const record = this.record();
    // `state` (slice 4b2′) and `losses` (5a′) only where `migrate` is served: the shipped build answers as before.
    return { root: "decided", dirDoId: this.dirDoId, record, occupied, ...(DIR_TEST_FLAG ? { state: record ? this.state() : null, losses: this.lossFacts() } : {}) };
  }

  /** The loss counters and the newest rows (§4.4); null when the root never held a loss (only its meta is read). */
  private lossFacts(): DirLossFacts | null {
    const since = this.meta("loss_since");
    if (since === null) return null;
    const rebuilt = new Map<number, boolean>();
    if (this.rows("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_ember_dir_rebuilds'").length) for (const r of this.rows("SELECT loss, done FROM _ember_dir_rebuilds")) rebuilt.set(Number(r.loss), Number(r.done) === 1);
    const rows = this.rows(`SELECT loss, cause, kind, scope, gen, at, deployed_at, ack_fast FROM _ember_dir_losses ORDER BY loss DESC LIMIT ${LOSS_ROWS_MAX}`).map(
      (r): DirLoss => ({
        loss: Number(r.loss),
        cause: String(r.cause),
        kind: r.kind === "legacy" ? "legacy" : "bump",
        scope: String(r.scope),
        gen: r.gen === null ? null : Number(r.gen),
        at: Number(r.at),
        deployedAt: r.deployed_at === null ? null : Number(r.deployed_at),
        ackFast: Number(r.ack_fast) === 1,
        ...(String(r.cause).startsWith("bump:") && rebuilt.has(Number(r.loss)) ? { rebuilt: rebuilt.get(Number(r.loss))! } : {}),
      }),
    );
    return { since: Number(since), acked: Number(this.meta("loss_acked") ?? "0"), rows };
  }

  /** Whether an unacknowledged loss exists (§4.4): two meta reads, no table. */
  private lossy(): boolean {
    const since = this.meta("loss_since");
    return since !== null && Number(since) > Number(this.meta("loss_acked") ?? "0");
  }

  /**
   * `POST /shards/losses` (§4.4, §15 row 36; unfenced, D-53). Only a root that adopted a `buckets` layout holds losses:
   * a `global` environment's root (restore records only) refuses, so no loss exists there.
   * - `record` with `loss`: a loss the registry allocated (the one allocator when `EMBER_REGISTRY` is bound), merged by
   *   its number and cause; `since` rises to it. The same cause under another number, or the number under another
   *   cause, is refused (`loss_conflict`): two allocators never both ran.
   * - `record` without `loss`: the root allocates, idempotently by the cause, **only without `EMBER_REGISTRY`**; with
   *   the registry bound it refuses (`registry_allocates`, F8): the runtime never allocates a loss number then.
   * - `ack`: with the registry bound, the registry's ack (its compare-and-set already ran), merged by maximum with its
   *   stored `fast` (BB5); without it, the ack is this compare-and-set: `acked = L` only where `since = L`, so an ack
   *   racing a newer loss is refused (`loss_newer`). Counters never decrease (I7).
   */
  losses(a: DirLossesArgs, registry: boolean): DirAnswer<{ loss?: number; since: number; acked: number }> {
    const bad = (why: string) => refuse("DirectoryMismatch", "bad_request", why);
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
      return this.storage.transactionSync(() => {
        this.storage.sql.exec(LOSSES_DDL);
        if (!registry) {
          if (acked() >= loss) return { ok: true as const, since: since(), acked: acked() };
          if (since() !== loss) return refuse("DirectoryMismatch", "loss_newer", since() > loss ? `loss ${since()} exists; acknowledge that one` : `no loss ${loss} is recorded (the newest is ${since()})`);
        }
        raise("loss_since", loss);
        raise("loss_acked", loss);
        if (acked() === loss) {
          // The flag is kept in the meta too: an ack re-sent before its record reached the root lands on the row when
          // the record arrives (BB5: re-sent as stored, never recomputed).
          this.setMeta("loss_ack_fast", fast === true ? "1" : "0");
          this.storage.sql.exec("UPDATE _ember_dir_losses SET ack_fast = ? WHERE loss = ?", fast === true ? 1 : 0, loss);
        }
        return { ok: true as const, since: since(), acked: acked() };
      });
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
    return this.storage.transactionSync(() => {
      this.storage.sql.exec(LOSSES_DDL);
      const byCause = this.rows("SELECT loss FROM _ember_dir_losses WHERE cause = ?", r.cause)[0];
      if (byCause && r.loss !== undefined && Number(byCause.loss) !== r.loss) return refuse("DirectoryMismatch", "loss_conflict", `cause ${r.cause} is loss ${String(byCause.loss)} here, not ${r.loss}`);
      const loss = byCause ? Number(byCause.loss) : (r.loss ?? Math.max(since(), acked()) + 1);
      // A re-sent record carrying the bump's deployment (`reregister` step 4, slice 6a′) completes the row.
      if (byCause && typeof r.deployedAt === "number") this.storage.sql.exec("UPDATE _ember_dir_losses SET deployed_at = ? WHERE loss = ? AND deployed_at IS NULL", r.deployedAt, loss);
      if (!byCause) {
        const taken = this.rows("SELECT cause FROM _ember_dir_losses WHERE loss = ?", loss)[0];
        if (taken) return refuse("DirectoryMismatch", "loss_conflict", `loss ${loss} is ${String(taken.cause)} here, not ${r.cause}`);
        const fast = loss === acked() && this.meta("loss_ack_fast") === "1" ? 1 : 0;
        this.storage.sql.exec("INSERT INTO _ember_dir_losses (loss, cause, kind, scope, gen, at, deployed_at, ack_fast) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", loss, r.cause, kind, scope, gen, r.at ?? Date.now(), r.deployedAt ?? null, fast);
        // Recording a `bump` loss starts the occupancy rebuild over its scope (§4.3 step 3, §4.5), from the alarm.
        if (kind === "bump" && DIR_TEST_FLAG) {
          this.storage.sql.exec(REBUILDS_DDL);
          this.storage.sql.exec("INSERT OR IGNORE INTO _ember_dir_rebuilds (loss, scope) VALUES (?, ?)", loss, scope);
          this.setMeta("rebuild_owed", "1");
          void this.storage.setAlarm(Date.now());
        }
      }
      raise("loss_since", loss);
      if (this.meta("loss_acked") === null) this.setMeta("loss_acked", "0");
      return { ok: true as const, loss, since: since(), acked: acked() };
    });
  }

  /** The record's migration state (§9.1): `closed` from `start` to `open`; a root that stored none is `open`. */
  private state(): DirState {
    return this.meta("dir_state") === "closed" ? "closed" : "open";
  }

  /**
   * `adopt(record, closed?)` (§9.1 step 3, from `global:main`'s `start`): the sticky layout record, adopted in state
   * `closed` when `closed` is set. Idempotent for the same record, and it never closes a record that is `open` (a
   * re-run of `start` after `open` changes nothing); a different record is refused (I7). Unfenced: the migration runs
   * under the registry's plain lock (`dir_op`), which the CLI takes and checks (D-53, D-56); the runtime keeps no fence.
   */
  adopt(a: { record: DirLayoutRecord; closed?: boolean }): DirAnswer<{ record: DirLayoutRecord; dirDoId: string; state?: DirState }> {
    const rec = a.record;
    if (!rec || rec.layout !== "buckets" || !isDirBuckets(rec.n) || !isDirIncarnation(rec.incarnation)) {
      return refuse("DirectoryMismatch", "layout", "adopt needs { layout: 'buckets', n: a power of two in 16..4096, incarnation }");
    }
    this.decide();
    const mine = this.record();
    if (mine && !sameDirLayout(mine, rec)) return refuse("DirectoryMismatch", "layout", `the root holds n = ${mine.n}, incarnation ${mine.incarnation}: a layout never changes`);
    const record: DirLayoutRecord = { layout: "buckets", n: rec.n, incarnation: rec.incarnation };
    if (!mine) {
      this.storage.transactionSync(() => {
        this.setMeta("dir_layout", JSON.stringify(record));
        if (a.closed === true) this.setMeta("dir_state", "closed");
      });
    }
    return { ok: true, record, dirDoId: this.dirDoId, ...(DIR_TEST_FLAG ? { state: this.state() } : {}) };
  }

  /**
   * `migrate`'s `open` (§9.1 step 7): the record named by `incarnation` moves to `open` (idempotent). From then on a
   * bucket's next registration hears `open` and the held shards register on their retries.
   */
  open(a: { incarnation: string }): DirAnswer<{ record: DirLayoutRecord; dirDoId: string }> {
    this.decide();
    const mine = this.record();
    if (!mine || mine.incarnation !== a?.incarnation) return refuse("DirectoryMismatch", "layout", `the root holds ${mine ? `incarnation ${mine.incarnation}` : "no layout"}, not ${String(a?.incarnation)}`);
    if (this.state() === "closed") this.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'dir_state'");
    return { ok: true, record: mine, dirDoId: this.dirDoId };
  }

  /**
   * `migrate --abort`'s step 2 (§9.1 "Abort"): while `closed`, drops the record named by `incarnation`, the occupancy the
   * copy recorded, the sentinels still owed and any loss (only a `flip:` loss recorded before `open` can exist then), so the root is back to "no layout adopted" (the only exception to the
   * record's stickiness). Refused once `open`. Idempotent: no record adopted is the aborted state. A sentinel write in
   * flight is awaited first, so none lands after the CLI deletes the registry's sentinels.
   */
  async abort(a: { incarnation: string }): Promise<DirAnswer<{ aborted: true }>> {
    this.decide();
    const mine = this.record();
    if (!mine) return { ok: true, aborted: true };
    if (mine.incarnation !== a?.incarnation) return refuse("DirectoryMismatch", "layout", `the root holds incarnation ${mine.incarnation}, not ${String(a?.incarnation)}`);
    if (this.state() !== "closed") return refuse("DirectoryMismatch", "open", "the migration is open: there is no rollback to the global layout after open");
    await this.sentinelWrite;
    this.storage.transactionSync(() => {
      this.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k IN ('dir_layout', 'dir_state')");
      this.storage.sql.exec("DELETE FROM _ember_dir_occupancy");
      this.storage.sql.exec(SENTINELS_DDL);
      this.storage.sql.exec("DELETE FROM _ember_dir_sentinels");
      this.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'sentinels_owed'");
      // A `flip:` loss the CLI recorded before `open` (catalog §9.1 step 7): the catalog never opened, nothing was lost.
      this.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k IN ('loss_since', 'loss_acked', 'loss_ack_fast')");
      this.storage.sql.exec(LOSSES_DDL);
      this.storage.sql.exec("DELETE FROM _ember_dir_losses");
    });
    return { ok: true, aborted: true };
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
    const done = () => this.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'sentinels_owed'");
    if (!owed.length) {
      this.storage.transactionSync(() => {
        this.storage.sql.exec("DELETE FROM _ember_dir_sentinels");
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
          this.storage.sql.exec("DELETE FROM _ember_dir_sentinels WHERE kind = ?", kind);
        } catch (e) {
          console.error(`ember: the directory root could not write the registry sentinel of kind ${kind} (retrying)`, e);
          const tries = Number(r.tries) + 1;
          this.storage.sql.exec("UPDATE _ember_dir_sentinels SET tries = ? WHERE kind = ?", tries, kind);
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
   * `start`'s first root call (§9.1 step 2): what the lossy decision reads from the root, its restore records (V10).
   * `restoresLost` (a reset of the root's storage, §4.5) comes with slice 6b: false until then.
   */
  startCheck(a: { p: number }): DirAnswer<{ p: number; restores: number; restoresLost: boolean; record: DirLayoutRecord | null }> {
    if (!DIR_TEST_FLAG) return refuse("DirectoryMismatch", "protocol", "this runtime's directory root takes no migration start");
    if (negotiateDirProtocol(a.p) === null) return refuse("DirectoryMismatch", "protocol", `the root serves directory protocols ${DIR_PROTOCOL} and above its floor, not ${String(a.p)}`);
    this.decide();
    // The adopted record too: `open` writes its marker only for the layout the root holds.
    return { ok: true, p: DIR_PROTOCOL, restores: this.restoreCount(), restoresLost: false, record: this.record() };
  }

  private restoreCount(): number {
    if (!this.rows("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_ember_dir_restores'").length) return 0;
    return Number(this.rows("SELECT COUNT(*) AS n FROM _ember_dir_restores")[0]?.n ?? 0);
  }

  /**
   * `restorePrepared(nonce, at)` (§4.6, V10, V13), in both layouts from slice 4a1: `global:main` records a restore it is
   * about to schedule, in this never-restored root, before scheduling it. Inserts `_ember_dir_restores(nonce, at)` (a
   * re-sent call of the same restore inserts nothing) and raises `bcast_floor` to `max(bcast_floor, resyncEpoch + 1)`.
   * In the `global` layout the root then exists holding only these rows and its marker; nothing else calls it.
   */
  restorePrepared(a: { nonce: string; at: number; resyncEpoch?: number }): DirAnswer<{ inserted: boolean; bcastFloor: number }> {
    if (typeof a?.nonce !== "string" || !/^[\w.:-]{1,100}$/.test(a.nonce) || !Number.isSafeInteger(a.at) || a.at < 0) return refuse("DirectoryMismatch", "restore", "restorePrepared takes { nonce, at (ms) }");
    const epoch = Number.isSafeInteger(a.resyncEpoch) && a.resyncEpoch! >= 0 ? a.resyncEpoch! : 0;
    this.decide();
    // §4.6, F6: no restore of `global:main` rolls the legacy table back under a running copy; finish or abort first.
    if (this.record() && this.state() === "closed") return refuse("DirectoryMismatch", "closed", "the shard catalog is migrating (the directory root says closed): finish `ember shards directory migrate` or abort it first");
    return this.storage.transactionSync(() => {
      this.storage.sql.exec("CREATE TABLE IF NOT EXISTS _ember_dir_restores (nonce TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID");
      const inserted = this.rows("INSERT OR IGNORE INTO _ember_dir_restores (nonce, at) VALUES (?, ?) RETURNING nonce", a.nonce, a.at).length > 0;
      const floor = Math.max(Number(this.meta("bcast_floor") ?? "0"), epoch + 1);
      if (String(floor) !== this.meta("bcast_floor")) this.setMeta("bcast_floor", String(floor));
      return { ok: true as const, inserted, bcastFloor: floor };
    });
  }

  /**
   * The occupancy rebuild (§4.5, slice 6a′), from the alarm: for each owed rebuild, `dirKinds(b)` of its scope buckets
   * in order, each answer's pairs inserted (insert-only, never deleting) with the cursor in one transaction, at most
   * `REBUILD_CALLS_MAX` calls per invocation (EE18). A failed call keeps the cursor and retries in a minute. Returns
   * when the next step is due (null: nothing owed).
   */
  async rebuildStep(kinds: (b: number) => Promise<DirAnswer<{ pairs: Array<[string, string]> }>>): Promise<number | null> {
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
        let owed = false;
        this.storage.transactionSync(() => {
          for (const [ns, grp] of ans.pairs) if (DIR_NAMESPACES.has(ns) && typeof grp === "string" && grp) owed = this.insertPair(ns, grp, b) || owed;
          this.storage.sql.exec("UPDATE _ember_dir_rebuilds SET next = ?, done = ? WHERE loss = ?", i + 1, i + 1 >= scope.length ? 1 : 0, Number(r.loss));
        });
        if (owed) void this.storage.setAlarm(Date.now());
      }
      if (scope.length === 0) this.storage.sql.exec("UPDATE _ember_dir_rebuilds SET done = 1 WHERE loss = ?", Number(r.loss));
    }
    // A loss recorded while a bucket call was in flight (the input gate opens on the RPC) queued a rebuild this pass
    // never read: the marker stays and the next invocation runs it (Gitar r4851941469).
    if (this.rows("SELECT 1 FROM _ember_dir_rebuilds WHERE done = 0 LIMIT 1").length) return Date.now();
    this.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'rebuild_owed'");
    return null;
  }

  /** Inserts one occupancy triple (insert-only); true when it is a kind's first, whose registry sentinel is now owed (K12). */
  private insertPair(ns: string, grp: string, b: number): boolean {
    const first = DIR_TEST_FLAG && ns === SHARDS && !this.rows("SELECT 1 FROM _ember_dir_occupancy WHERE ns = ? AND grp = ? LIMIT 1", ns, grp).length;
    this.storage.sql.exec("INSERT OR IGNORE INTO _ember_dir_occupancy (ns, grp, bucket) VALUES (?, ?, ?)", ns, grp, b);
    if (!first) return false;
    this.storage.sql.exec(SENTINELS_DDL);
    this.storage.sql.exec("INSERT OR IGNORE INTO _ember_dir_sentinels (kind) VALUES (?)", grp);
    this.setMeta("sentinels_owed", "1");
    return true;
  }

  /** `dirOccupy` (§4.5): inserts the pairs of bucket `b` (insert-only), answers the record and `dir_do_id`. */
  occupy(a: DirOccupyArgs): DirOccupied {
    if (negotiateDirProtocol(a.p) === null) return refuse("DirectoryMismatch", "protocol", `the root serves directory protocols ${DIR_PROTOCOL} and above its floor, not ${String(a.p)}`);
    if (!Array.isArray(a.pairs) || !a.pairs.every((x) => Array.isArray(x) && DIR_NAMESPACES.has(x[0]) && typeof x[1] === "string" && x[1].length > 0)) {
      return refuse("DirectoryMismatch", "pairs", "dirOccupy takes [namespace, group] pairs of a known namespace");
    }
    this.decide();
    const rec = this.record();
    if (!rec) return { ok: true, adopted: false, p: DIR_PROTOCOL, dirDoId: this.dirDoId };
    if (!Number.isInteger(a.b) || a.b < 0 || a.b >= rec.n) return refuse("DirectoryMismatch", "bucket", `bucket ${String(a.b)} is outside 0..${rec.n - 1}`);
    if (a.layout !== undefined && !sameDirLayout(rec, { layout: "buckets", n: a.layout?.n, incarnation: a.layout?.incarnation })) {
      return refuse("DirectoryMismatch", "layout", `the root holds n = ${rec.n}, incarnation ${rec.incarnation}; the bucket's caller sent n = ${String(a.layout?.n)}, incarnation ${String(a.layout?.incarnation)}`);
    }
    let owed = false;
    this.storage.transactionSync(() => {
      // A kind no bucket held before: its registry sentinel is owed (K12), written by the alarm, never on this path.
      for (const [ns, grp] of a.pairs) owed = this.insertPair(ns, grp, a.b) || owed;
    });
    if (owed) void this.storage.setAlarm(Date.now());
    return { ok: true, adopted: true, p: DIR_PROTOCOL, record: rec, dirDoId: this.dirDoId, ...(DIR_TEST_FLAG ? { state: this.state() } : {}) };
  }

  /**
   * `dirOccupancy` (§4.5, §6.1): one uncached read per reader page. The reader carries the `buckets` record it knows
   * (so it is a deciding caller); a different record, or none adopted, is refused.
   */
  occupancy(a: { p: number; record: DirLayoutRecord; ns: string; grp?: string; losses?: boolean }): DirOccupancyAnswer {
    if (negotiateDirProtocol(a.p) === null) return refuse("DirectoryMismatch", "protocol", `the root serves directory protocols ${DIR_PROTOCOL} and above its floor, not ${String(a.p)}`);
    if (!DIR_NAMESPACES.has(a.ns) || (a.grp !== undefined && (typeof a.grp !== "string" || a.grp.length === 0))) return refuse("DirectoryMismatch", "namespace", "dirOccupancy takes a known namespace and, optionally, a group");
    if (!a.record || a.record.layout !== "buckets") return refuse("DirectoryMismatch", "layout", "dirOccupancy needs the reader's buckets record");
    this.decide();
    const rec = this.record();
    if (!rec) return refuse("DirectoryMismatch", "not-adopted", "the directory root has adopted no layout");
    if (!sameDirLayout(rec, a.record)) return refuse("DirectoryMismatch", "layout", `the root holds n = ${rec.n}, incarnation ${rec.incarnation}`);
    const rows =
      a.grp === undefined
        ? this.rows("SELECT ns, grp, bucket FROM _ember_dir_occupancy WHERE ns = ? ORDER BY grp, bucket", a.ns)
        : this.rows("SELECT ns, grp, bucket FROM _ember_dir_occupancy WHERE ns = ? AND grp = ? ORDER BY bucket", a.ns, a.grp);
    // The admin reader's loss facts (§6.1, §4.4): asked only by `GET /shards`; `ctx.shards` never reads them.
    return { ok: true, p: DIR_PROTOCOL, record: rec, dirDoId: this.dirDoId, buckets: rows.map((r) => [String(r.ns), String(r.grp), Number(r.bucket)]), ...(a.losses === true && this.lossy() ? { lossy: true as const } : {}) };
  }
}

/** `dirOccupancy`'s answer (§6.1): the occupied `[ns, grp, bucket]` triples; `lossy` when asked and an unacknowledged loss exists. */
export type DirOccupancyAnswer = DirAnswer<{ p: number; record: DirLayoutRecord; dirDoId: string; buckets: Array<[string, string, number]>; lossy?: true }>;

/** The directory object for `role` (a bucket runs its first transaction now, a root on its first deciding call). */
export function openDirectory(storage: DurableObjectStorage, role: DirRole, persisted: boolean, callRoot: OccupyCall): DirBucket | DirRoot {
  return role.kind === "root" ? new DirRoot(storage, role, persisted) : new DirBucket(storage, role, persisted, callRoot);
}
