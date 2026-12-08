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

import { bucketOf, compareCodePoints, DIR_MAX_BUCKETS, DIR_PROTOCOL, isDirBuckets, isDirIncarnation, negotiateDirProtocol, parseDirLayout, REPLICATED_SOURCE, sameDirLayout, wellFormed, type DirLayout, type DirLayoutRecord } from "@freecorps/ember-server";
import { isValidShardName } from "./config.ts";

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
 * is inert: the layout secret is ignored (II5, as without bucket support), no shard calls a bucket, `global:main` never
 * leaves the `global` phase and its new RPCs refuse.
 */
export const DIR_TEST_FLAG: boolean = typeof __EMBER_DIR_TEST__ === "boolean" && __EMBER_DIR_TEST__;

/**
 * @internal Tests only, read only under `DIR_TEST_FLAG`: the layout secret as a Worker would carry it (the test pool
 * shares one env), the freeze threshold, the copy's batch and per-invocation RPC cap, lowered so a test reaches them,
 * a delay before `global:main` answers a legacy page (a stalled legacy call, CR5), and failed registration and restore
 * record calls (slice 4a1).
 */
export const dirTest: {
  layout?: string | undefined;
  freezeBytes?: number | undefined;
  copyBatch?: number | undefined;
  copyRpcs?: number | undefined;
  legacyDelayMs?: number | undefined;
  failLegacy?: number | undefined;
  /** The next `failRegister` registration attempts fail before their RPC (a bucket that cannot be reached, §5). */
  failRegister?: number | undefined;
  /** Registration attempts made (one per pass of §4.2's path), counted while `failRegister` is set. */
  registerAttempts?: number | undefined;
  /** The next `failRestoreRecord` `restorePrepared` calls fail (a root that cannot be reached, §4.6). */
  failRestoreRecord?: number | undefined;
  /** A registration attempt's deadline in place of `GATE_ATTEMPT_MS` (a hung RPC, §5). */
  attemptMs?: number | undefined;
  /** When set, `global:main.registerShard` records each call it receives (its shard and options). */
  registerShardCalls?: Array<{ shard: string; opts: { resync?: boolean; dir?: { registeredAt: number } } }> | undefined;
} = {};

/** A page of `global:main`'s legacy catalog (`shardDirectory`, `legacyPage`); `legacy` and `retired` only for a caller with `p` (§6.1). */
export interface LegacyDirectoryPage {
  shards: Array<{ shard: string; kind: string; key: string; registeredAt: number; retired?: true }>;
  next: string | null;
  legacy?: LegacyPhase;
}

/** The layout a runtime knows from its secret (catalog §4.2): null without the flag, without a secret, or malformed. */
export function dirLayoutOf(env: object): DirLayout | null {
  if (!DIR_TEST_FLAG) return null;
  const p = parseDirLayout(dirTest.layout ?? (env as { EMBER_DIR_LAYOUT?: unknown }).EMBER_DIR_LAYOUT);
  return p && "layout" in p ? p.layout : null;
}

/** `legacy` (catalog §4.1, §9.2), in order: merged by maximum, never decreasing in the root. */
export const LEGACY_PHASES = ["global", "copying", "copied", "retired", "deleted"] as const;
export type LegacyPhase = (typeof LEGACY_PHASES)[number];
export const legacyRank = (v: unknown): number => LEGACY_PHASES.indexOf(v as LegacyPhase);

export type DirRole = { kind: "bucket"; b: number } | { kind: "root" };
export type DirRefusalCode = "DirectoryMismatch" | "DirectoryFenced" | "DirectoryRole";
/** A directory RPC's refusal: nothing changed. */
export interface DirRefusal {
  ok: false;
  code: DirRefusalCode;
  reason: string;
  message: string;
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
/** The legacy mirror's queue (§9.2, P7, m5), created by the first registration that queues a row. */
const MIRROR_DDL = [
  "CREATE TABLE IF NOT EXISTS _ember_dir_mirror (kind TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (kind, key)) WITHOUT ROWID",
  "CREATE INDEX IF NOT EXISTS _ember_dir_mirror_at ON _ember_dir_mirror (at, kind, key)",
];
const ROOT_DDL = ["CREATE TABLE IF NOT EXISTS _ember_dir_occupancy (ns TEXT NOT NULL, grp TEXT NOT NULL, bucket INTEGER NOT NULL, PRIMARY KEY (ns, grp, bucket)) WITHOUT ROWID"];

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

/** The root's `dirOccupy` answer. */
export type DirOccupied = DirAnswer<{ adopted: true; p: number; record: DirLayoutRecord; dirDoId: string; legacy?: LegacyPhase } | { adopted: false; p: number; dirDoId: string }>;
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

/**
 * The `{ registeredAt, gen, p, layout, legacy }` of catalog §5: `legacy` is the root's phase as this bucket last learned
 * it (from `dirOccupy`, or `retired` from the mirror's answer), null when it never learned one.
 */
export interface DirRegistered {
  registeredAt: number;
  gen: number;
  p: number;
  layout: DirLayoutRecord;
  legacy: LegacyPhase | null;
}

/** The root's acknowledgment of a pair: the record it adopted, its identity and its `legacy` (slice 4a1). */
interface Occupied {
  record: DirLayoutRecord;
  dirDoId: string;
  legacy?: LegacyPhase;
}

export class DirBucket extends DirectoryObject {
  /** Single flight per (ns, grp) (V8): the root's first contact in flight, or done, for this instance. */
  private readonly occupying = new Map<string, Promise<DirOccupied>>();

  constructor(
    storage: DurableObjectStorage,
    role: { kind: "bucket"; b: number },
    persisted: boolean,
    private readonly callRoot: OccupyCall,
    private readonly callLegacy: LegacyMirrorCall,
  ) {
    super(storage, role, persisted);
    // A bucket is persisted before anything else runs (§2.1): its first transaction runs at boot.
    this.firstTransaction(BUCKET_DDL);
    this.rearmAtBoot();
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
          if (!ans.ok || !ans.adopted) this.occupying.delete(key);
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
    return { record: ans.record, dirDoId: ans.dirDoId, ...(legacyRank(ans.legacy) >= 0 ? { legacy: ans.legacy! } : {}) };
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

  /** Inside the commit's transaction: adopts the acknowledged record (sticky) and remembers the root's `dir_do_id`. */
  private commitOccupied(acks: readonly Occupied[]): void {
    for (const ack of acks) {
      if (!this.record()) this.setMeta("dir_layout", JSON.stringify({ layout: "buckets", n: ack.record.n, incarnation: ack.record.incarnation }));
      if (this.meta("root_do_id") !== ack.dirDoId) this.setMeta("root_do_id", ack.dirDoId);
      if (ack.legacy !== undefined && legacyRank(ack.legacy) > legacyRank(this.meta("dir_legacy"))) this.setMeta("dir_legacy", ack.legacy);
    }
  }

  /** The root's `legacy` as this bucket learned it (§5's ack): from `dirOccupy`, at least `retired` once the mirror heard it. */
  private legacyKnown(): LegacyPhase | null {
    const v = this.meta("dir_legacy");
    const known = legacyRank(v) >= 0 ? (v as LegacyPhase) : null;
    return this.meta("mirror_stopped") === "retired" && legacyRank(known) < legacyRank("retired") ? "retired" : known;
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

  /** `dirRegister` (catalog §5): the shard's row, after its group's occupancy; the bucket's clock stamps it. */
  async register(a: DirRegisterArgs): Promise<DirAnswer<DirRegistered>> {
    this.retryArm();
    const bad = this.check(a, [a.shard]);
    if (bad) return bad;
    const gen = Number.isSafeInteger(a.gen) && a.gen! >= 0 ? a.gen! : 0;
    const kind = a.shard.slice(0, a.shard.indexOf(":"));
    const acks = await this.occupyAll(a, [kind]);
    if (!Array.isArray(acks)) return acks;
    const now = Date.now();
    const r = this.storage.transactionSync(() => {
      this.commitOccupied(acks);
      this.holdKinds([kind], now);
      const up = this.upsert(a.shard, now, gen, "shard");
      // The legacy mirror (§9.2, m5): every row a registration inserts, a forward's included, until the mirror stops.
      // Not a malformed name: its canonical form may route elsewhere (§2), and the registration's own legacy write
      // holds the name as registered. Only under the test flag (slice 2): the shipped build queues nothing, since its
      // `global:main` takes no `legacyMirror` (a queue there would retry forever).
      if (DIR_TEST_FLAG && up.inserted && this.meta("mirror_stopped") === null && wellFormed(a.shard) === a.shard) {
        if (!this.hasMirror) {
          for (const sql of MIRROR_DDL) this.storage.sql.exec(sql);
          this.setMeta("mirror", "1");
        }
        this.storage.sql.exec("INSERT OR IGNORE INTO _ember_dir_mirror (kind, key, at) VALUES (?, ?, ?)", ...canonicalId(a.shard), now);
        return { ...up, queued: true };
      }
      return { ...up, queued: false };
    });
    // Armed in this synchronous section, before the answer: the alarm's write is covered by the output gate with
    // the queued row (and a bucket that boots with a queue and no alarm arms one, `rearmAtBoot`).
    if (r.queued) this.arm(++this.sinceArmed >= MIRROR_BATCH ? now : now + MIRROR_WAIT_MS);
    return { ok: true, registeredAt: r.registeredAt, gen: r.gen, p: DIR_PROTOCOL, layout: this.record()!, legacy: this.legacyKnown() };
  }

  /** `dirImport` (the legacy copy, §9.2): rows with their `registeredAt`, `origin = legacy`, in one transaction. */
  async import(a: DirImportArgs): Promise<DirAnswer<{ p: number; inserted: number; existing: number }>> {
    this.retryArm();
    if (!Array.isArray(a.rows) || a.rows.length > DIR_IMPORT_MAX) return refuse("DirectoryMismatch", "batch", `dirImport takes 0..${DIR_IMPORT_MAX} rows`);
    const bad = this.check(
      a,
      a.rows.map((r) => r?.shard),
    );
    if (bad) return bad;
    if (a.rows.some((r) => !Number.isSafeInteger(r.registeredAt) || r.registeredAt < 0)) return refuse("DirectoryMismatch", "batch", "dirImport needs an integer registeredAt (ms) per row");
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
    this.retryArm();
    const bad = this.check(a, []);
    if (bad) return bad;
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
    this.retryArm();
    if (typeof a.shard !== "string" || !isValidShardName(a.shard)) return refuse("DirectoryMismatch", "shard", `not a shard name: ${JSON.stringify(a.shard)}`);
    const mine = this.record();
    if (mine && bucketOf(a.shard, mine.n) !== this.b) return refuse("DirectoryMismatch", "route", `${a.shard} belongs to bucket ${bucketOf(a.shard, mine.n)}, not ${this.b}`);
    const row = this.rows("SELECT kind, key, registered_at, gen, origin, malformed FROM _ember_dir_shards WHERE kind = ? AND key = ?", ...canonicalId(a.shard))[0];
    return { ok: true, row: row ? toRow(row) : null };
  }

  // ---------------------------------------------------------------------------------------------- the legacy mirror

  /** Rows queued since the alarm last ran (the 1,000-row trigger; in memory, a reset only delays it to the 60 s). */
  private sinceArmed = 0;

  private get hasMirror(): boolean {
    return this.meta("mirror") !== null;
  }

  /**
   * Arms the alarm at `at` unless this bucket set one at or before it (`mirror_alarm`, cleared when the alarm runs):
   * synchronous, with no `getAlarm()` first, so it is issued in the caller's section (§9.2, I15).
   */
  private arm(at: number): void {
    const set = this.meta("mirror_alarm");
    if (set !== null && Number(set) <= at) return;
    this.setMeta("mirror_alarm", String(at));
    // A failed write leaves no alarm: `mirror_alarm` would make every later arm a no-op, so it is cleared (unless a
    // later arm replaced it) and the check runs again on the next request (`retryArm`), or at the next boot.
    Promise.resolve(this.storage.setAlarm(at)).catch((e: unknown) => {
      if (this.meta("mirror_alarm") === String(at)) this.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'mirror_alarm'");
      this.armFailed("set", e);
    });
  }

  /** Set when the alarm's check or write failed: the next request runs the check again (`retryArm`). */
  private rearmDue = false;
  /** The check in flight (one at a time). */
  private rearming = false;

  /** A queue with no alarm (a reset between the queued row and the arm, an alarm that exhausted its retries) is armed at boot. */
  private rearmAtBoot(): void {
    this.rearm();
  }

  /** The next request after a failed check or arm runs the check again. */
  private retryArm(): void {
    if (this.rearmDue && !this.rearming) this.rearm();
  }

  /**
   * Arms a queue that has no alarm. Never a floating rejection: a failed `getAlarm()` (or the arm's `setAlarm()`)
   * is logged and leaves `rearmDue`, so the next request checks again, and a reset of the bucket checks at its boot.
   */
  private rearm(): void {
    this.rearmDue = false;
    if (this.meta("mirror_stopped") !== null || !this.hasMirror) return;
    const first = this.rows("SELECT at FROM _ember_dir_mirror ORDER BY at, kind, key LIMIT 1")[0];
    if (!first) return;
    this.rearming = true;
    Promise.resolve()
      .then(() => this.storage.getAlarm())
      .then((cur) => {
        if (cur !== null) return;
        this.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'mirror_alarm'");
        this.arm(Math.max(Date.now(), Number(first.at) + MIRROR_WAIT_MS, Number(this.meta("mirror_retry_at") ?? 0)));
      })
      .catch((e: unknown) => this.armFailed("check", e))
      .finally(() => (this.rearming = false));
  }

  private armFailed(what: "check" | "set", e: unknown): void {
    this.rearmDue = true;
    console.error(`ember: shard catalog: bucket ${this.b} could not ${what === "check" ? "read" : "set"} its legacy mirror's alarm; its next request checks again`, e);
  }

  /**
   * The bucket's alarm: one `legacyMirror` batch (§9.2, P7) of up to 1,000 queued rows, when 1,000 are queued or 60 s
   * after the oldest. `applied`: the rows leave the queue; `frozen` (with `legacy_frozen_at`, persisted by minimum as
   * `mirror_frozen_at`, FF4) and `retired`: the mirror stops for good; `Unavailable` or a failed call: the batch stays
   * and the bucket backs off (1 s doubling to 60 s, with jitter), reset by the next ack.
   */
  async alarm(): Promise<void> {
    this.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'mirror_alarm'");
    this.sinceArmed = 0;
    if (this.meta("mirror_stopped") !== null || !this.record() || !this.hasMirror) return;
    const now = Date.now();
    const retryAt = Number(this.meta("mirror_retry_at") ?? 0);
    if (retryAt > now) return this.arm(retryAt);
    const head = this.rows(
      "SELECT m.kind, m.key, m.at, s.registered_at FROM _ember_dir_mirror m LEFT JOIN _ember_dir_shards s ON s.kind = m.kind AND s.key = m.key ORDER BY m.at, m.kind, m.key LIMIT ?",
      MIRROR_BATCH,
    );
    if (!head.length) return;
    const oldest = Number(head[0]!.at);
    if (head.length < MIRROR_BATCH && oldest + MIRROR_WAIT_MS > now) return this.arm(oldest + MIRROR_WAIT_MS);
    // Every queued row has its catalog row (model D's "mirror rows" check): `register` queues a row only in the
    // transaction that inserts its catalog row, under the same canonical id, and no catalog row is ever deleted (a
    // re-registration only updates one). A queued row without one is a bug: the alarm fails loudly and sends and
    // dequeues nothing, so the batch `applied` dequeues is exactly the batch `global:main` wrote.
    const orphan = head.find((r) => r.registered_at === null);
    if (orphan) {
      throw new Error(
        `ember: shard catalog: bucket ${this.b} holds ${String(orphan.kind)}:${String(orphan.key)} in its legacy mirror queue without its catalog row (a queued row is inserted with its catalog row, which is never deleted)`,
      );
    }
    const sent = head;
    let ans: LegacyMirrorAnswer;
    try {
      ans = await this.callLegacy({ p: DIR_PROTOCOL, rows: sent.map((r) => ({ shard: `${String(r.kind)}:${String(r.key)}`, registeredAt: Number(r.registered_at) })) });
    } catch (e) {
      ans = { ok: false, code: "Unavailable", reason: "directory", message: String((e as Error)?.message ?? e) };
    }
    const done = () => {
      for (const r of sent) this.storage.sql.exec("DELETE FROM _ember_dir_mirror WHERE kind = ? AND key = ?", r.kind, r.key);
    };
    if (ans.ok && ans.state === "applied") {
      this.storage.transactionSync(() => {
        done();
        this.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k IN ('mirror_backoff', 'mirror_retry_at')");
      });
      const first = this.rows("SELECT at FROM _ember_dir_mirror ORDER BY at, kind, key LIMIT 1")[0];
      const full = this.rows("SELECT 1 FROM _ember_dir_mirror LIMIT 1 OFFSET ?", MIRROR_BATCH - 1).length > 0;
      if (ans.skipped?.length) console.warn(`ember: shard catalog: global:main skipped ${ans.skipped.length} mirrored row(s) its version refuses`, ans.skipped.slice(0, 10));
      if (first) this.arm(full ? Date.now() : Number(first.at) + MIRROR_WAIT_MS);
      return;
    }
    if (ans.ok) {
      // `retired` or `frozen`: the mirror stops for good; the freeze time is kept by minimum (FF4).
      const stop = ans;
      this.storage.transactionSync(() => {
        if (stop.state === "frozen") {
          const had = this.meta("mirror_frozen_at");
          if (had === null || stop.legacyFrozenAt < Number(had)) this.setMeta("mirror_frozen_at", String(stop.legacyFrozenAt));
        }
        this.setMeta("mirror_stopped", stop.state);
        if (this.hasMirror) this.storage.sql.exec("DELETE FROM _ember_dir_mirror");
      });
      return;
    }
    const backoff = Math.min(MIRROR_BACKOFF_MAX_MS, Math.max(MIRROR_BACKOFF_MIN_MS, 2 * Number(this.meta("mirror_backoff") ?? MIRROR_BACKOFF_MIN_MS / 2)));
    const at = Date.now() + Math.round(backoff * (1 + Math.random() / 2));
    this.storage.transactionSync(() => {
      this.setMeta("mirror_backoff", String(backoff));
      this.setMeta("mirror_retry_at", String(at));
    });
    this.arm(at);
  }

  /** The mirror's state, for tests and status: queued rows, whether it stopped, the freeze it persisted. */
  mirrorState(): { queued: number; stopped: string | null; frozenAt: number | null; retryAt: number | null } {
    const f = this.meta("mirror_frozen_at");
    const r = this.meta("mirror_retry_at");
    return { queued: this.hasMirror ? Number(this.rows("SELECT COUNT(*) AS n FROM _ember_dir_mirror")[0]?.n ?? 0) : 0, stopped: this.meta("mirror_stopped"), frozenAt: f === null ? null : Number(f), retryAt: r === null ? null : Number(r) };
  }

  /** `dirKinds(b)` (§2, V7): the (namespace, group) pairs this bucket holds. */
  kinds(): DirAnswer<{ pairs: Array<[string, string]> }> {
    this.retryArm();
    return { ok: true, pairs: this.rows("SELECT ns, grp FROM _ember_dir_kinds ORDER BY ns, grp").map((r) => [String(r.ns), String(r.grp)]) };
  }
}

/** A shard name's catalog identity (§2): `(kind, key)` of its `toWellFormed()` form. */
export function canonicalId(shard: string): [string, string] {
  const canon = wellFormed(shard);
  const colon = canon.indexOf(":");
  return [canon.slice(0, colon), canon.slice(colon + 1)];
}

/** The legacy mirror's batch, its wait, and the bucket's backoff on `Unavailable` (§9.2). */
export const MIRROR_BATCH = 1000;
export const MIRROR_WAIT_MS = 60_000;
const MIRROR_BACKOFF_MIN_MS = 1000;
const MIRROR_BACKOFF_MAX_MS = 60_000;

/** `global:main.legacyMirror`'s answer (§9.2): a refusal is an answer, so it crosses RPC intact. */
export type LegacyMirrorAnswer =
  | { ok: true; state: "applied"; applied: number; /** Rows this version refuses (dequeued, logged). */ skipped?: string[] }
  | { ok: true; state: "retired" }
  | { ok: true; state: "frozen"; legacyFrozenAt: number }
  | { ok: false; code: "Unavailable"; reason: "directory" | "protocol"; message: string };
export interface LegacyMirrorArgs {
  p: number;
  rows: Array<{ shard: string; registeredAt: number }>;
}
/** How a bucket reaches `global:main` (the Shard passes its counted stub's `legacyMirror`). */
export type LegacyMirrorCall = (a: LegacyMirrorArgs) => Promise<LegacyMirrorAnswer>;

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

/** The root's admin read (§4.5, Y1): "no root" for empty storage, nothing written. */
export type DirRootStatus =
  | { root: "none" }
  | { root: "decided"; dirDoId: string; record: DirLayoutRecord | null; maxFence: number; occupied: number; legacy?: LegacyPhase; legacyFrozenAt?: number };

/** The root's `legacy` and freeze (§4.1, §9.2, DD7), as `dirLegacy` answers them. */
export type DirLegacyAnswer = DirAnswer<{ p: number; legacy: LegacyPhase; legacyFrozenAt: number | null; record: DirLayoutRecord; dirDoId: string }>;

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
  private get maxFence(): number {
    return Number(this.meta("max_fence") ?? "0");
  }

  /** An admin read: never creates the root (Y1). */
  status(): DirRootStatus {
    if (!this.persisted) return { root: "none" };
    const occupied = Number(this.rows("SELECT COUNT(*) AS n FROM _ember_dir_occupancy")[0]?.n ?? 0);
    const legacy = this.legacyPhase;
    const frozen = this.frozenAt;
    // Past `global` only (slice 2): a root that never left it answers as slice 1's did.
    return { root: "decided", dirDoId: this.dirDoId, record: this.record(), maxFence: this.maxFence, occupied, ...(legacy !== "global" ? { legacy } : {}), ...(frozen !== null ? { legacyFrozenAt: frozen } : {}) };
  }

  private get legacyPhase(): LegacyPhase {
    return (this.meta("legacy") as LegacyPhase | null) ?? "global";
  }
  private get frozenAt(): number | null {
    const v = this.meta("legacy_frozen_at");
    return v === null ? null : Number(v);
  }

  /**
   * `dirLegacy` (§9.2, V2, DD7): `global:main`'s root-first commits and its read back. A proposed `legacy` is merged by
   * maximum and a proposed freeze by the earliest time (sticky: never cleared), in one transaction, and the answer is
   * the root's value after it: `global:main` commits a transition or the freeze only once this ack names it. No
   * proposal: a read. Refused before the root adopted a layout (a `global` environment has no phases past `global`).
   */
  legacy(a: { p: number; legacy?: LegacyPhase; frozenAt?: number; fence?: number }): DirLegacyAnswer {
    // Slice 2's path: inert in the shipped build (nothing merged, nothing persisted).
    if (!DIR_TEST_FLAG) return refuse("DirectoryMismatch", "protocol", "this runtime's directory root takes no legacy phase or freeze");
    if (negotiateDirProtocol(a.p) === null) return refuse("DirectoryMismatch", "protocol", `the root serves directory protocols ${DIR_PROTOCOL} and above its floor, not ${String(a.p)}`);
    if (a.legacy !== undefined && legacyRank(a.legacy) < 0) return refuse("DirectoryMismatch", "legacy", `not a legacy phase: ${JSON.stringify(a.legacy)}`);
    if (a.frozenAt !== undefined && (!Number.isSafeInteger(a.frozenAt) || a.frozenAt < 0)) return refuse("DirectoryMismatch", "frozen", "a freeze time is an integer (ms)");
    // A root never created (a `global` environment) stays empty: nothing to merge without an adopted layout.
    const record = this.persisted ? (this.decide(), this.record()) : null;
    if (!record) return refuse("DirectoryMismatch", "not-adopted", "the directory root has adopted no layout");
    // The ack of `copying` on behalf of `start` carries its fence (§4.1 rule 3): checked again here, raised with the merge.
    const fenced = a.fence === undefined ? null : this.fenceRefusal(a.fence);
    if (fenced) return fenced;
    this.storage.transactionSync(() => {
      if (a.fence !== undefined) this.raiseFence(a.fence);
      if (a.legacy !== undefined && legacyRank(a.legacy) > legacyRank(this.legacyPhase)) this.setMeta("legacy", a.legacy);
      const had = this.frozenAt;
      if (a.frozenAt !== undefined && (had === null || a.frozenAt < had)) this.setMeta("legacy_frozen_at", String(a.frozenAt));
    });
    return { ok: true, p: DIR_PROTOCOL, legacy: this.legacyPhase, legacyFrozenAt: this.frozenAt, record, dirDoId: this.dirDoId };
  }

  /**
   * `adopt(record, fence?)` (§9.1 step 2, from `global:main`'s `start` in slice 4a1): the sticky layout record. The
   * fence is checked before anything is recorded: below `max_fence` → `DirectoryFenced`; without one, accepted only
   * while `max_fence = 0` (§4.1 rule 3; the registry check of the fence comes with slice 4b1a). Idempotent for the same
   * record; a different one is refused (I7).
   */
  adopt(a: { record: DirLayoutRecord; fence?: number }): DirAnswer<{ record: DirLayoutRecord; dirDoId: string; maxFence: number }> {
    const rec = a.record;
    if (!rec || rec.layout !== "buckets" || !isDirBuckets(rec.n) || !isDirIncarnation(rec.incarnation)) {
      return refuse("DirectoryMismatch", "layout", "adopt needs { layout: 'buckets', n: a power of two in 16..4096, incarnation }");
    }
    if (a.fence !== undefined && (!Number.isSafeInteger(a.fence) || a.fence < 1)) return refuse("DirectoryFenced", "fence", "a fence is a positive integer");
    this.decide();
    const max = this.maxFence;
    const fenced = this.fenceRefusal(a.fence);
    if (fenced) return fenced;
    const mine = this.record();
    if (mine && !sameDirLayout(mine, rec)) return refuse("DirectoryMismatch", "layout", `the root holds n = ${mine.n}, incarnation ${mine.incarnation}: a layout never changes`);
    const record: DirLayoutRecord = { layout: "buckets", n: rec.n, incarnation: rec.incarnation };
    this.storage.transactionSync(() => {
      if (!mine) this.setMeta("dir_layout", JSON.stringify(record));
      this.raiseFence(a.fence);
    });
    return { ok: true, record, dirDoId: this.dirDoId, maxFence: Math.max(max, a.fence ?? 0) };
  }

  /**
   * The fence rule of §4.1 rule 3: a fence below `max_fence` is refused, and a call without one is accepted only while
   * `max_fence = 0` (no CLI lease ever touched this environment). The registry check of the fence comes with 4b1a.
   */
  private fenceRefusal(fence: number | undefined): DirRefusal | null {
    if (fence !== undefined && (!Number.isSafeInteger(fence) || fence < 1)) return refuse("DirectoryFenced", "fence", "a fence is a positive integer");
    const max = this.maxFence;
    return (fence === undefined ? max !== 0 : fence < max) ? refuse("DirectoryFenced", "fence", `fence ${fence ?? "(none)"} is below the highest seen, ${max}`) : null;
  }
  /** Inside a transaction, after `fenceRefusal` passed: an accepted fence raises `max_fence`. */
  private raiseFence(fence: number | undefined): void {
    if (fence !== undefined && fence > this.maxFence) this.setMeta("max_fence", String(fence));
  }

  /**
   * `start`'s first root call (§9.1 step 2, n4): the fence is checked and raised before `global:main` records anything,
   * and the answer carries what the lossy decision reads from the root: its restore records (V10). `restoresLost` (a
   * reset of the root's storage, §4.5) comes with slice 6b: false until then.
   */
  startCheck(a: { p: number; fence?: number }): DirAnswer<{ p: number; restores: number; restoresLost: boolean; maxFence: number }> {
    if (!DIR_TEST_FLAG) return refuse("DirectoryMismatch", "protocol", "this runtime's directory root takes no migration start");
    if (negotiateDirProtocol(a.p) === null) return refuse("DirectoryMismatch", "protocol", `the root serves directory protocols ${DIR_PROTOCOL} and above its floor, not ${String(a.p)}`);
    this.decide();
    const fenced = this.fenceRefusal(a.fence);
    if (fenced) return fenced;
    this.storage.transactionSync(() => this.raiseFence(a.fence));
    return { ok: true, p: DIR_PROTOCOL, restores: this.restoreCount(), restoresLost: false, maxFence: this.maxFence };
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
    return this.storage.transactionSync(() => {
      this.storage.sql.exec("CREATE TABLE IF NOT EXISTS _ember_dir_restores (nonce TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID");
      const inserted = this.rows("INSERT OR IGNORE INTO _ember_dir_restores (nonce, at) VALUES (?, ?) RETURNING nonce", a.nonce, a.at).length > 0;
      const floor = Math.max(Number(this.meta("bcast_floor") ?? "0"), epoch + 1);
      if (String(floor) !== this.meta("bcast_floor")) this.setMeta("bcast_floor", String(floor));
      return { ok: true as const, inserted, bcastFloor: floor };
    });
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
    this.storage.transactionSync(() => {
      for (const [ns, grp] of a.pairs) this.storage.sql.exec("INSERT OR IGNORE INTO _ember_dir_occupancy (ns, grp, bucket) VALUES (?, ?, ?)", ns, grp, a.b);
    });
    return { ok: true, adopted: true, p: DIR_PROTOCOL, record: rec, dirDoId: this.dirDoId, legacy: this.legacyPhase };
  }

  /**
   * `dirOccupancy` (§4.5, §6.1): one uncached read per reader page. The reader carries the `buckets` record it knows
   * (so it is a deciding caller); a different record, or none adopted, is refused.
   */
  occupancy(a: { p: number; record: DirLayoutRecord; ns: string; grp?: string }): DirOccupancyAnswer {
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
    // `legacy` (§6.1): the root's phase, which readers use (§4.1) to decide whether a page merges the legacy table.
    return { ok: true, p: DIR_PROTOCOL, record: rec, dirDoId: this.dirDoId, buckets: rows.map((r) => [String(r.ns), String(r.grp), Number(r.bucket)]), legacy: this.legacyPhase };
  }
}

/** `dirOccupancy`'s answer (§6.1): the occupied `[ns, grp, bucket]` triples and the root's `legacy`. */
export type DirOccupancyAnswer = DirAnswer<{ p: number; record: DirLayoutRecord; dirDoId: string; buckets: Array<[string, string, number]>; legacy: LegacyPhase }>;

/** The directory object for `role` (a bucket runs its first transaction now, a root on its first deciding call). */
export function openDirectory(storage: DurableObjectStorage, role: DirRole, persisted: boolean, callRoot: OccupyCall, callLegacy: LegacyMirrorCall): DirBucket | DirRoot {
  return role.kind === "root" ? new DirRoot(storage, role, persisted) : new DirBucket(storage, role, persisted, callRoot, callLegacy);
}
