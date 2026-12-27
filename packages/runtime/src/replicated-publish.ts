// `.replicated()` tables published to R2 (#220 slice 1, docs/design/replicated-snapshots.md §4–§5): `global:main`'s
// side of the pull layout. The Shard builds a `Publisher` in `global:main` with the `EMBER_REPLICAS` binding and
// `EMBER_REPLICAS_LAYOUT` (or a committed layout), which `ember deploy` and `ember replicas migrate` send (#220 slice 3).
//
// - **Groups** (D-r5): kinds that receive exactly the same tables share a group `g`, the hash of those tables'
//   manifests. A group's version is the seq of its last row; its deltas chain from that version.
// - **Objects** (D-r4, §4.2): immutable gzip NDJSON, keyed by group, lineage, this incarnation's boot id and seqs, with
//   the SHA-256 of their decoded text in the head. `head.json` is the one mutable object, written under a CAS on the
//   etag last read or written, with a fresh `put` stamp in every body (R2's etag is the body's MD5, gotcha 12).
// - **Boot check and fence** (D-r3, §5.1): before it publishes or collects its log, the publisher reads the head
//   uncached, keeps or replaces the lineage, and rewrites the head under CAS. A failed CAS re-runs both.
// - **A publish turn** (§4.3): intent, the log-gap check, one delta per touched group, snapshots when needed (new group,
//   repair, gap, deltas past half the snapshot), merging past 64 deltas, the head, the ledger, the log's GC, the
//   objects' GC after a grace.
// - **The cap** (D-r11, Q6): a commit that would grow a group past 20,000 rows or 32 MiB fails with `LimitExceeded`.
// - **The layout marker** (#220 slice 3, D-73): `pub_layout` in the meta, committed by `ember replicas migrate`'s
//   resume or, for a new environment, by `EMBER_REPLICAS_LAYOUT=pull`. Heads carry `layout: "pull"` from then on and
//   targets act only on a marked head; a marked head read at boot commits it again (R2 is the witness a restore of
//   `global:main` cannot roll back). Before the commit (the migration's steps 4–5) the publisher runs beside today's
//   push and never collects the log, so an abort leaves push every row it still owes.

import { DocSetHash, EmberError, replicatedGroups, replicatedSnapshot, replicatedTablesOf, type ReplicatedGroup as GroupDef, type RowChange, type SchemaManifest, type SqlDriver } from "@freecorps/ember-server";
import { replicasLayoutOf } from "./config.ts";
import { BROADCAST_LOG, currentSeq, ensureBroadcastTables } from "./replicated.ts";
import { parse, stringify } from "./wire.ts";
import type { HeadCacheLayer } from "./replicated-pull.ts";

declare const __EMBER_REPLICAS_TEST__: boolean | undefined;

/**
 * The replicated tables' test flag (note D-r15, §13): a Vitest build-time constant (`define` in this package's
 * vitest.config.ts), never a Worker var or secret, so no deployed Worker carries it. Since slice 3 the layout decides
 * whether a Shard publishes or pulls; the flag only lets the `replicas` project's tests reach `replicasTest`'s knobs
 * (and defaults their layout to `"pull"`).
 */
export const REPLICAS_TEST_FLAG: boolean = typeof __EMBER_REPLICAS_TEST__ === "boolean" && __EMBER_REPLICAS_TEST__;

/** @internal Tests only, read only under `REPLICAS_TEST_FLAG` (folded to `false` in `dist/`): knobs a test lowers to reach them. */
export const replicasTest: {
  /** The objects' GC grace in place of `GC_GRACE_MS`. */
  graceMs?: number | undefined;
  /** The debounce in place of `PUBLISH_DEBOUNCE_MS`. */
  debounceMs?: number | undefined;
  /** The cap's rows in place of `GROUP_MAX_ROWS` (a test reaches it with a few rows). */
  maxRows?: number | undefined;
  /** Called between the objects' PUTs and the head's (a test holds or fails the turn there). */
  beforeHeadPut?: (() => Promise<void>) | undefined;
  /** Targets (replicated-pull.ts): the clock of `staleness`, `headTtl` and the backoff in place of `Date.now` (C2). */
  pullNow?: (() => number) | undefined;
  /** Targets: `staleness`, `headTtl` and `waitMs` in place of the defaults (§6.1, D-r8). */
  staleness?: number | undefined;
  headTtl?: number | undefined;
  waitMs?: number | undefined;
  /** Targets: wraps the bucket they read (tests count or fail R2 reads). Read when the isolate's head source is made. */
  pullBucket?: ((b: ReplicaBucket) => ReplicaBucket) | undefined;
  /** Targets: wraps or drops the Cache API layer (D-r8) they read through. Read when the isolate's head source is made. */
  pullCache?: ((layer: HeadCacheLayer | null) => HeadCacheLayer | null) | undefined;
  /** Targets: how long a read of the head and of an object may take. Read when the isolate's head source is made. */
  pullTimeouts?: { head: number; object: number } | undefined;
  /** Targets: called between a pull's fetch and its apply, with the shard's name (M3: a test lands a delta there). */
  beforePullApply?: ((shard: string) => Promise<void>) | undefined;
  /**
   * In place of `EMBER_REPLICAS_LAYOUT` when the env has none (D-73): the `replicas` project defaults to `"pull"`; a
   * test sets `"migrating"` or `null` (today's push) to walk `ember replicas migrate`'s steps.
   */
  layout?: "pull" | "migrating" | null | undefined;
  /** The pause's `retryAfterMs` in place of `PAUSE_RETRY_MS` (a deferred job comes back within a test). */
  pauseRetryMs?: number | undefined;
  /** `global:main`'s push deliveries (the drain's RPC to a target), counted when set to a number (C1: 0 in the pull layout). */
  pushRpcs?: number | undefined;
} = {};

/** `EMBER_REPLICAS_LAYOUT` (D-73); the `replicas` test project's build defaults it to `"pull"` (`replicasTest.layout`). */
export const layoutOf = (env: object): "pull" | "migrating" | null =>
  replicasLayoutOf(env) ?? (REPLICAS_TEST_FLAG ? (replicasTest.layout === undefined ? "pull" : replicasTest.layout) : null);

export const PUBLISH_PREFIX = "rep/v1/";
export const HEAD_KEY = `${PUBLISH_PREFIX}head.json`;
/** A group's cap in the pull layout (Q6): a snapshot is read and written in one turn. Bytes: UTF-8 of the wire JSON. */
export const GROUP_MAX_ROWS = 20_000;
export const GROUP_MAX_BYTES = 32 * 1024 * 1024;
/**
 * The snapshot rows one turn holds before it leaves the groups still waiting for a snapshot to the next turn (at once):
 * a turn holds at most this plus one group (§4.3, review M2). Each table is read once per turn, whatever its groups.
 */
export const SNAPSHOT_TURN_BYTES = GROUP_MAX_BYTES;
/** One object per chunk of at most this much (§4.2). */
export const CHUNK_MAX_ROWS = 20_000;
export const CHUNK_MAX_BYTES = 8 * 1024 * 1024;
/** Past this many deltas, the oldest are merged into one (§4.3 step 5). */
export const MAX_DELTAS = 64;
/** Deltas since the base above half the snapshot, and at least this much, make a new snapshot (§4.3 step 4). */
export const SNAPSHOT_MIN_DELTA_BYTES = 256 * 1024;
export const PUBLISH_DEBOUNCE_MS = 1_000;
export const GC_GRACE_MS = 60 * 60_000;
export const REPAIR_EVERY_MS = 60 * 60_000;
const BACKOFF_MAX_MS = 60_000;
/** Fence attempts in one boot check before the turn gives up (another writer keeps changing the head). */
const FENCE_ATTEMPTS = 3;

export const GROUPS_TABLE = "_ember_rep_groups";
export const OBJECTS_TABLE = "_ember_rep_objects";
const META = "_ember_bcast_meta";

export const PUBLISH_DDL = [
  `CREATE TABLE IF NOT EXISTS ${GROUPS_TABLE} (g TEXT PRIMARY KEY, kinds TEXT NOT NULL, set_hash TEXT NOT NULL, seq INTEGER NOT NULL, base INTEGER NOT NULL, last_at INTEGER NOT NULL, deltas INTEGER NOT NULL, bytes INTEGER NOT NULL, rows INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ${OBJECTS_TABLE} (key TEXT PRIMARY KEY, g TEXT NOT NULL, kind TEXT NOT NULL, tl TEXT NOT NULL, from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, created_at INTEGER NOT NULL, unref_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS ${OBJECTS_TABLE}_by_unref ON ${OBJECTS_TABLE} (unref_at) WHERE unref_at IS NOT NULL`,
];

type Db = Pick<SqlDriver, "exec" | "transaction">;
type Manifest = Pick<SchemaManifest, "tables">;
const rows = (db: Db, sql: string, ...params: Array<string | number | null>) => db.exec(sql, ...params).rows;

// ------------------------------------------------------------------------------------------------ head

/** A lineage `[gen, nonce]` (D-r2): `gen` orders lineages, the random `nonce` tells two of one `gen` apart. */
export type Lineage = [number, string];
export interface ObjectRef {
  key: string;
  /** Stored (gzipped) size. */
  bytes: number;
  /** SHA-256 (hex) of the decoded NDJSON text. */
  sha256: string;
}
export interface DeltaRef extends ObjectRef {
  from: number;
  to: number;
  at: number;
}
export interface HeadGroup {
  /** The group's tables' manifests, hashed (`replicatedVersion` restricted to them): equal to the group's key. */
  set: string;
  /** Kinds that receive exactly these tables; `"*"` stands for every kind no `to` names. */
  kinds: string[];
  /** The group's version: the seq of its last published row (D-r5). */
  seq: number;
  base: number;
  snap: { seq: number; rows: number; chunks: ObjectRef[] };
  /** Deltas after `base`, chained (`from` = the previous `to`). */
  deltas: DeltaRef[];
  /** `older` chains from here to `base` (equal to `base` when there is none). */
  retainFrom: number;
  older: DeltaRef[];
}
/**
 * The deltas of `e` that chain from `from` up to its version, or null (a hole: `from` is below what is retained).
 * A target's switch (replicated-pull.ts) and `verify` read a group through it, so the two never replay different chains.
 */
export function chainFrom(e: HeadGroup, from: number): DeltaRef[] | null {
  if (from < e.retainFrom) return null;
  const out: DeltaRef[] = [];
  let cur = from;
  for (const d of from >= e.base ? e.deltas : [...e.older, ...e.deltas]) {
    if (d.to <= cur) continue;
    if (d.from > cur) return null;
    out.push(d);
    cur = d.to;
  }
  return cur >= e.seq ? out : null;
}

export interface Head {
  v: 1;
  tl: Lineage;
  /** The publish cut, bounded by `intent` (§5.1). */
  seq: number;
  at: number;
  /** Boot id and counter, fresh in every head PUT (D-r3). */
  put: string;
  /** The layout marker (D-73): present once `pub_layout` is committed. Targets act only on a head that carries it. */
  layout?: "pull";
  groups: Record<string, HeadGroup>;
}

export const sameTl = (a: Lineage | null, b: Lineage | null) => !!a && !!b && a[0] === b[0] && a[1] === b[1];
const named = (g: HeadGroup): string[] => [...g.snap.chunks.map((c) => c.key), ...g.deltas.map((d) => d.key), ...g.older.map((d) => d.key)];
/** The next boot check starts a new lineage, so every target reloads a snapshot: the log no longer tells them what changed. */
export function forgetLineage(db: SqlDriver): void {
  ensureBroadcastTables(db);
  db.exec(`DELETE FROM ${META} WHERE k = 'pub_tl'`);
}
/** Every key a head names. */
export const headKeys = (h: Head): Set<string> => new Set(Object.values(h.groups).flatMap(named));

export function parseHead(text: string): Head {
  const h = JSON.parse(text) as Head;
  if (h?.v !== 1 || !Array.isArray(h.tl) || typeof h.seq !== "number" || typeof h.groups !== "object" || h.groups === null) throw new Error("replicated tables: head.json is not a v1 head");
  return h;
}

// ------------------------------------------------------------------------------------------------ groups

export type { ReplicatedGroup as GroupDef } from "@freecorps/ember-server";
export { replicatedGroups };

/** Every row of one replicated table, oldest first, as `replicatedSnapshot` reads them (one synchronous pass). */
function tableRows(db: Db, m: Manifest, t: string) {
  // A table without `to` is received by "*", one with `to` by its first kind.
  return replicatedSnapshot((sql, ...p) => rows(db, sql, ...p), { tables: { [t]: m.tables[t]! } }, m.tables[t]!.replicated?.to?.[0] ?? "*");
}

/** Rows and bytes (UTF-8 of the wire JSON) of every replicated table: the migration's cap precondition (§11.3 step 1). */
export function replicatedTableSizes(db: Db, m: Manifest): Record<string, { rows: number; bytes: number }> {
  return Object.fromEntries(replicatedTablesOf(m).map((t) => [t, sizeOf(db, m, t)]));
}
function sizeOf(db: Db, m: Manifest, t: string): { rows: number; bytes: number } {
  const s = { rows: 0, bytes: 0 };
  for (const r of tableRows(db, m, t)) {
    s.rows++;
    s.bytes += utf8Length(stringify(r.doc));
  }
  return s;
}
const countRows = (db: Db, t: string): number => Number(rows(db, `SELECT COUNT(*) AS n FROM "${t.replaceAll('"', '""')}"`)[0]?.n ?? 0);

// ------------------------------------------------------------------------------------------------ codec

/** One line of an object (§4.2): a delta line carries `s`, a snapshot line does not. */
export type ObjectLine = { s?: number; t: string; id: string; op: "upsert" | "delete"; doc?: Record<string, unknown> };

/** A delta line from a log row, its `doc` kept as the log's own text (no re-encoding). */
const deltaLine = (seq: number, table: string, id: string, op: string, doc: string | null): string =>
  op === "delete" ? `{"s":${seq},"t":${JSON.stringify(table)},"id":${JSON.stringify(id)},"op":"delete"}` : `{"s":${seq},"t":${JSON.stringify(table)},"id":${JSON.stringify(id)},"op":"upsert","doc":${doc ?? "{}"}}`;
export const encodeLine = (l: ObjectLine): string => stringify(l);

/** UTF-8 length of a string without encoding it (the cap and the chunks count bytes, not UTF-16 units). */
export function utf8Length(s: string): number {
  let n = s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) i++; // a surrogate pair: 4 bytes, counted 2 + 2
    else if (c >= 0x800) n += 2;
    else if (c >= 0x80) n += 1;
  }
  return n;
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

async function pipe(bytes: Uint8Array, t: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Response(new Response(bytes).body!.pipeThrough(t));
  return new Uint8Array(await out.arrayBuffer());
}

/** NDJSON text → the stored body (gzip) and the SHA-256 of the text. */
export async function encodeObject(text: string): Promise<{ body: Uint8Array; sha256: string }> {
  const raw = new TextEncoder().encode(text);
  const [body, digest] = await Promise.all([pipe(raw, new CompressionStream("gzip")), crypto.subtle.digest("SHA-256", raw)]);
  return { body, sha256: hex(digest) };
}

/** A stored body → its lines, after checking the SHA-256 of the decoded text (a mismatch throws, as a lost object). */
export async function decodeObject(body: ArrayBuffer | Uint8Array, sha256: string): Promise<ObjectLine[]> {
  return (await decodeObjectSized(body, sha256)).lines;
}

/** `decodeObject`, with the decoded size (a target's catch-up is bounded by decoded bytes, §6.3). */
export async function decodeObjectSized(body: ArrayBuffer | Uint8Array, sha256: string): Promise<{ lines: ObjectLine[]; bytes: number }> {
  const raw = await pipe(body instanceof Uint8Array ? body : new Uint8Array(body), new DecompressionStream("gzip"));
  if (hex(await crypto.subtle.digest("SHA-256", raw)) !== sha256) throw new Error("replicated tables: an object's SHA-256 does not match its head");
  const text = new TextDecoder().decode(raw);
  return { lines: text ? text.split("\n").map((l) => parse(l) as ObjectLine) : [], bytes: raw.length };
}

/**
 * Chunks of at most `CHUNK_MAX_ROWS` lines and `CHUNK_MAX_BYTES` of UTF-8, one at a time (the caller writes each before
 * the next is joined). An empty input is one empty chunk.
 */
export function* chunkLines(parts: Iterable<readonly string[]>): Generator<string> {
  let cur: string[] = [];
  let size = 0;
  let yielded = false;
  for (const lines of parts) {
    for (const l of lines) {
      const n = utf8Length(l) + 1;
      if (cur.length && (cur.length >= CHUNK_MAX_ROWS || size + n > CHUNK_MAX_BYTES)) {
        yielded = true;
        yield cur.join("\n");
        cur = [];
        size = 0;
      }
      cur.push(l);
      size += n;
    }
  }
  if (cur.length || !yielded) yield cur.join("\n");
}

/** `n` counts this boot's snapshots: a repair at the version of an earlier snapshot never reuses its keys (I-r1). */
const snapKey = (g: string, tl: Lineage, boot: string, seq: number, n: number, i: number) => `${PUBLISH_PREFIX}snap/${g}/${tl[0]}-${tl[1]}/${boot}/${seq}-${n}/${i}.ndjson.gz`;
const deltaKey = (g: string, tl: Lineage, boot: string, from: number, to: number) => `${PUBLISH_PREFIX}delta/${g}/${tl[0]}-${tl[1]}/${boot}/${from}-${to}.ndjson.gz`;

// ------------------------------------------------------------------------------------------------ the bucket

/** What the publisher uses of an R2 bucket (`EMBER_REPLICAS`); tests pass a fake with MD5 etags and CAS. */
export interface ReplicaBucket {
  get(key: string): Promise<{ etag: string; arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string> } | null>;
  /** `size`: the stored bytes, compared with the head's `bytes` (a truncated or replaced object is a loss, §5.3). */
  head(key: string): Promise<{ etag: string; size: number } | null>;
  put(key: string, value: string | Uint8Array, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }): Promise<{ etag: string } | null>;
  delete(keys: string | string[]): Promise<void>;
}

// ------------------------------------------------------------------------------------------------ the pause

/** `rep_paused` (§11.3 step 3): set by `ember replicas migrate`, durable; `refused` counts the writes it refused. */
export type RepPause = { at: number; refused: number };
/** What the refusal tells a client to wait: the pause lasts one deploy (≈ 15–35 s, §11.3). */
export const PAUSE_RETRY_MS = 30_000;

export function readPause(db: Db): RepPause | null {
  ensureBroadcastTables(db);
  const r = rows(db, `SELECT v FROM ${META} WHERE k = 'rep_paused'`)[0];
  return r ? (JSON.parse(String(r.v)) as RepPause) : null;
}
export function writePause(db: Db, p: RepPause | null): void {
  ensureBroadcastTables(db);
  if (p) db.exec(`INSERT INTO ${META} (k, v) VALUES ('rep_paused', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, JSON.stringify(p));
  else db.exec(`DELETE FROM ${META} WHERE k = 'rep_paused'`);
}
/**
 * `rep_verified` (Gitar on #370): the lineage the migration last verified, written by a verify that matched and by the
 * resume before its commit. Only a marked head of this lineage clears the pause at boot (D-73), so writes resume on a
 * verified lineage only. Kept after the resume: a restore into the pause after the verify brings both back together.
 * Deleted by a fresh pause and by the abort, so a verify from an earlier, aborted run is never resumed on (no writes
 * since it were verified).
 */
export function readVerified(db: Db): Lineage | null {
  ensureBroadcastTables(db);
  const r = rows(db, `SELECT v FROM ${META} WHERE k = 'rep_verified'`)[0];
  return r ? (JSON.parse(String(r.v)) as Lineage) : null;
}
/** `null` deletes it: a fresh pause and the abort do (a verify belongs to the pause it ran in). */
export function writeVerified(db: Db, tl: Lineage | null): void {
  ensureBroadcastTables(db);
  if (tl) db.exec(`INSERT INTO ${META} (k, v) VALUES ('rep_verified', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, JSON.stringify(tl));
  else db.exec(`DELETE FROM ${META} WHERE k = 'rep_verified'`);
}
/** Whether `pub_layout` is committed (the pull layout, D-73). */
export function layoutCommitted(db: Db): boolean {
  ensureBroadcastTables(db);
  return rows(db, `SELECT 1 AS x FROM ${META} WHERE k = 'pub_layout'`).length > 0;
}

// ------------------------------------------------------------------------------------------------ the cap

/**
 * Rows and bytes (UTF-8 of the wire JSON) per replicated table, for the cap (D-r11, Q6). Counted once by a scan (the
 * first replicated commit of an incarnation), then moved by each commit's changes. A commit's totals count only once the
 * log shows it committed (`check`); otherwise the next check scans again.
 */
export class CapCounter {
  constructor(readonly maxRows = GROUP_MAX_ROWS) {}
  private totals: Map<string, { rows: number; bytes: number }> | null = null;
  /** The last check's totals, and the log seq its commit ends at. */
  private pending: { seq: number; totals: Map<string, { rows: number; bytes: number }> } | null = null;

  /**
   * Inside the commit's transaction, after its writes and their log rows (`logReplicated`, one per change to a
   * replicated table): throws `LimitExceeded` when a group it grows ends above the cap.
   */
  check(db: Db, m: Manifest, groups: readonly GroupDef[], changes: readonly RowChange[]): void {
    const delta = new Map<string, { rows: number; bytes: number }>();
    let logged = 0;
    for (const c of changes) {
      if (!m.tables[c.table]?.replicated) continue;
      logged++;
      const d = delta.get(c.table) ?? { rows: 0, bytes: 0 };
      d.rows += (c.after ? 1 : 0) - (c.before ? 1 : 0);
      d.bytes += (c.after ? utf8Length(stringify(c.after)) : 0) - (c.before ? utf8Length(stringify(c.before)) : 0);
      delta.set(c.table, d);
    }
    if (!delta.size) return;
    // The log before this commit's rows. The commit that left `pending` ended the log at `pending.seq` if it committed:
    // a rolled-back commit takes its log rows and the AUTOINCREMENT counter with it, and a commit without replicated
    // changes (which may reuse its version) does not move the log. Any other seq: its totals never counted, scan again.
    const before = currentSeq(db) - logged;
    if (this.pending) {
      this.totals = before === this.pending.seq ? this.pending.totals : null;
      this.pending = null;
    }
    let after: Map<string, { rows: number; bytes: number }>;
    if (this.totals) {
      after = new Map(this.totals);
      for (const [t, d] of delta) {
        const cur = after.get(t) ?? { rows: 0, bytes: 0 };
        after.set(t, { rows: cur.rows + d.rows, bytes: cur.bytes + d.bytes });
      }
    } else {
      // The scan sees this commit's writes already (it runs inside its transaction).
      after = new Map(Object.entries(replicatedTableSizes(db, m)));
    }
    for (const g of groups) {
      let grows = false;
      let n = 0;
      let bytes = 0;
      for (const t of g.tables) {
        const d = delta.get(t);
        if (d && (d.rows > 0 || d.bytes > 0)) grows = true;
        n += after.get(t)?.rows ?? 0;
        bytes += after.get(t)?.bytes ?? 0;
      }
      if (grows && (n > this.maxRows || bytes > GROUP_MAX_BYTES)) {
        throw new EmberError(
          "LimitExceeded",
          `replicated tables: this write would grow the group of ${g.tables.join(", ")} to ${n} rows and ${bytes} bytes, above the pull layout's cap of ${this.maxRows} rows or ${GROUP_MAX_BYTES} bytes (docs/design/contracts.md "Replicated tables")`,
          { limit: "replicatedGroup", rows: n, bytes, maxRows: this.maxRows, maxBytes: GROUP_MAX_BYTES },
        );
      }
    }
    this.pending = { seq: before + logged, totals: after };
  }
}

// ------------------------------------------------------------------------------------------------ the publisher

export interface PublishStatus {
  /** `"migrating"`: bound, `pub_layout` not committed yet (`ember replicas migrate` steps 4–5); `"pull"` once it is. */
  layout: "pull" | "migrating";
  lineage: Lineage | null;
  /** The head's seq; null until this incarnation has read or written the head. */
  seq: number | null;
  /** `pub_intent`: the cut of the last turn that began writing (≥ `seq`, above it after a turn that did not finish). */
  intent: number;
  publishedAt: number | null;
  groups: Array<{ g: string; kinds: string[]; seq: number; base: number; deltas: number; bytes: number; rows: number }>;
  /**
   * Groups the publisher does not snapshot because they are above the cap (a deploy made them so: commits cannot, D-r11).
   * They are left out of the head and checked again hourly; `ember deploy` refuses such a manifest from #220 slice 3.
   */
  oversize: Array<{ g: string; tables: string[]; rows: number; bytes: number | null; maxRows: number; maxBytes: number }>;
  lastError: string | null;
}

/** One group of `POST /replicas/migration/verify` (§11.3 step 5): R2's objects against the tables at the head's seq. */
export interface VerifyGroup {
  g: string;
  tables: string[];
  source: { rows: number; hash: string };
  /** Null: the group is not in the head (above the cap; one whose snapshot waits for a later turn makes the verify not ready). */
  r2: { rows: number; hash: string } | null;
  match: boolean;
}
export type VerifyResult = { ready: false; reason: string; lineage: Lineage | null } | { ready: true; lineage: Lineage; seq: number; match: boolean; groups: VerifyGroup[] };

export interface PublisherOptions {
  bucket: ReplicaBucket;
  db: Db;
  manifest: () => Manifest;
  now?: () => number;
  graceMs?: number | undefined;
  debounceMs?: number | undefined;
  maxRows?: number | undefined;
  /** In place of `SNAPSHOT_TURN_BYTES` (tests reach it with a few rows). */
  turnBytes?: number | undefined;
  /** With the hourly check of the objects, after the publish: a failure of it is logged, and is none of the turn's. */
  hourly?: (() => Promise<void>) | undefined;
  /** Between the objects' PUTs and the head's: tests only. */
  beforeHeadPut?: (() => Promise<void>) | undefined;
  /**
   * Whether push rows remain (`_ember_bcast_targets`, deleted in pages after the commit): the log is not collected
   * while any does (A-M3), so a push that comes back before they are gone still finds every row it owes.
   */
  pushRowsLeft?: (() => boolean) | undefined;
}

/** What a turn did (tests count it: ≤ groups touched + 1 class A operations without snapshots or merges). */
export interface TurnResult {
  puts: number;
  snapshots: number;
  deltas: number;
  merged: number;
  collected: number;
  published: boolean;
  /** Tables read for snapshots (each at most once per turn). */
  tableReads: number;
  /** The most snapshot rows (UTF-8 bytes of their lines) held at once. */
  heldBytes: number;
  /** Groups whose snapshot waits for the next turn (`turnBytes` reached). */
  deferred: number;
}

/** `global:main`'s publisher (one per object instance). `turn` runs in its alarm, one at a time. */
export class Publisher {
  readonly bucket: ReplicaBucket;
  private readonly db: Db;
  private readonly manifest: () => Manifest;
  private readonly now: () => number;
  private readonly graceMs: number;
  private readonly debounceMs: number;
  private readonly turnBytes: number;
  private readonly beforeHeadPut: (() => Promise<void>) | undefined;
  private readonly hourly: (() => Promise<void>) | undefined;
  /** This boot's id (D-r4): in every object key and every head stamp. New at each boot check. */
  private boot = "";
  private stamps = 0;
  private snaps = 0;
  private booted = false;
  /** `resyncAll` was called since the last boot check began. */
  private anew = false;
  /** The head as last read or written, and its etag (the CAS's). */
  private view: { head: Head; etag: string } | null = null;
  /** `intent` at the last successful fence: a later boot check compares the head with it (§5.1). */
  private fenceIntent: number | null = null;
  /** The stamp of a head PUT whose outcome is unknown (it threw): finding it in R2 means this incarnation wrote it. */
  private doubt: string | null = null;
  /** Groups whose named objects R2 lost or corrupted: snapshotted at the next publish (§5.3). */
  private readonly repair = new Set<string>();
  /** Groups above the cap: left out of the head until `retryAt` (m4). */
  private readonly oversize = new Map<string, { tables: string[]; rows: number; bytes: number | null; retryAt: number }>();
  /** Groups over half the cap already warned about, once per instance. */
  private readonly large = new Set<string>();
  /** Ledger keys written since the last head (a turn that failed before its head PUT left them): the next reconcile's. */
  private readonly unsettled = new Set<string>();
  private repairAt = 0;
  private dueAt: number | null = null;
  private gcAt: number | null | undefined = undefined;
  private failures = 0;
  private logged = false;
  private running: Promise<TurnResult> | null = null;
  lastError: string | null = null;
  readonly cap: CapCounter;
  private groupsMemo: { m: Manifest; groups: GroupDef[] } | null = null;
  private committedMemo: boolean | undefined;
  private readonly pushRowsLeft: () => boolean;

  constructor(o: PublisherOptions) {
    this.bucket = o.bucket;
    this.db = o.db;
    this.manifest = o.manifest;
    this.now = o.now ?? Date.now;
    this.graceMs = o.graceMs ?? GC_GRACE_MS;
    this.debounceMs = o.debounceMs ?? PUBLISH_DEBOUNCE_MS;
    this.turnBytes = o.turnBytes ?? SNAPSHOT_TURN_BYTES;
    this.beforeHeadPut = o.beforeHeadPut;
    this.hourly = o.hourly;
    this.pushRowsLeft = o.pushRowsLeft ?? (() => false);
    this.cap = new CapCounter(o.maxRows);
  }

  /** The groups of the deployed manifest (computed once per manifest). */
  groups(): GroupDef[] {
    const m = this.manifest();
    if (this.groupsMemo?.m !== m) this.groupsMemo = { m, groups: replicatedGroups(m) };
    return this.groupsMemo.groups;
  }

  /** Booted in this incarnation (boot check and fence done, no CAS failure since). */
  get isBooted(): boolean {
    return this.booted;
  }

  /** A commit logged replicated changes: publish within the debounce (D-r11). `now`: at once (the object's start). */
  schedule(at = this.now() + this.debounceMs): void {
    if (this.dueAt === null || at < this.dueAt) this.dueAt = at;
  }

  /** When the alarm should run a turn (null: nothing due). */
  nextAt(): number | null {
    let at = this.dueAt;
    if (this.booted) {
      if (this.gcAt === undefined) this.gcAt = this.readGcAt();
      for (const x of [this.gcAt, this.repairAt]) if (x !== null && (at === null || x < at)) at = x;
    }
    return at;
  }

  /** The `meta` rows of the publisher (`pub_tl`, `pub_intent`). */
  private meta(k: string): string | null {
    const r = rows(this.db, `SELECT v FROM ${META} WHERE k = ?`, k)[0];
    return r ? String(r.v) : null;
  }
  private setMeta(k: string, v: string): void {
    this.db.exec(`INSERT INTO ${META} (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, k, v);
  }
  private lineage(): Lineage | null {
    const v = this.meta("pub_tl");
    return v === null ? null : (JSON.parse(v) as Lineage);
  }
  private intent(): number {
    return Number(this.meta("pub_intent") ?? 0);
  }

  /** `pub_layout` is committed: heads carry the marker, the log is collected, push is off (D-73). */
  get committed(): boolean {
    return (this.committedMemo ??= layoutCommitted(this.db));
  }

  /**
   * Commits the pull layout (D-73): `pub_layout`, and the migration's pause cleared in the same transaction when `unpause`
   * (a marked head found at boot: the migration that set it ended). The next head carries the marker.
   */
  commitLayout(o: { unpause?: boolean } = {}): void {
    this.db.transaction(() => {
      this.setMeta("pub_layout", "pull");
      if (o.unpause) writePause(this.db, null);
    });
    this.committedMemo = true;
    this.schedule(this.now());
  }

  /** The view's head, once this incarnation has read or written it. */
  get head(): Head | null {
    return this.view?.head ?? null;
  }

  /**
   * Admin `{ all: true }` in the pull layout (§8.4): the next turn starts a new lineage, so every target puts the snapshot in place of its copy,
   * once, at its next check (#811). On disk when this returns. What it answers: the tables of the groups above the cap. Then nothing
   * is done: the new lineage would be without those groups, and their targets without news.
   */
  resyncAll(): string[][] {
    const m = this.manifest();
    const sum = (g: GroupDef, of: (t: string) => number) => g.tables.reduce((n, t) => n + of(t), 0);
    // (The rows are read only of a group that has no more than it may.)
    const large = this.groups().filter((g) => sum(g, (t) => countRows(this.db, t)) > this.cap.maxRows || sum(g, (t) => sizeOf(this.db, m, t).bytes) > GROUP_MAX_BYTES);
    if (large.length) return large.map((g) => g.tables);
    // One that was above it is not any more: it does not wait for its hourly look (the new lineage would be without it).
    this.oversize.clear();
    this.db.transaction(() => forgetLineage(this.db));
    this.anew = true;
    this.schedule(this.now());
    return [];
  }

  /** The log, the meta and the publisher's tables (at `global:main`'s boot: its first commit logs). */
  ensureTables(): void {
    ensureBroadcastTables(this.db);
    for (const s of PUBLISH_DDL) this.db.exec(s);
  }

  private stamp(): string {
    return `${this.boot}:${++this.stamps}`;
  }

  /** CAS PUT of the head; false: the head is not the one this publisher last read or wrote. */
  private async putHead(h: Head, etag: string | null): Promise<boolean> {
    const res = await this.bucket.put(HEAD_KEY, JSON.stringify(h), { onlyIf: etag === null ? { etagDoesNotMatch: "*" } : { etagMatches: etag } });
    if (!res) return false;
    this.view = { head: h, etag: res.etag };
    return true;
  }

  /**
   * The boot check and its fence (§5.1): read the head uncached, keep the lineage or start a new one, rewrite the head
   * under CAS with a fresh stamp. Booted only once a fence succeeds; a failed fence reads and decides again.
   */
  async bootCheck(): Promise<void> {
    this.ensureTables();
    this.booted = this.anew = false;
    this.boot = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    this.stamps = 0;
    for (let attempt = 0; attempt < FENCE_ATTEMPTS; attempt++) {
      const obj = await this.bucket.get(HEAD_KEY);
      const head = obj ? parseHead(await obj.text()) : null;
      // D-73: a marked head proves the layout was committed (by any incarnation): a restore to before the commit takes
      // it back, so it is committed again here. The migration's pause is cleared only when that head is of the lineage
      // the migration verified (`rep_verified`, Gitar on #370): after a lineage that moved during resume's wait, or a
      // restore to before the verify, the pause stays for a verify and a resume (the status shows it, `ember deploy`
      // warns), so writes never resume on a lineage nobody verified.
      if (head?.layout === "pull") {
        const unpause = !!readPause(this.db) && sameTl(readVerified(this.db), head.tl);
        if (!this.committed || unpause) this.commitLayout({ unpause });
      }
      const tl = this.lineage();
      // After a CAS failure in this incarnation, compare with the intent of the last successful fence (§5.1).
      const intent = this.fenceIntent ?? this.intent();
      // A head stamped by this incarnation (its last confirmed PUT, or one whose answer was lost) is its own write, at a
      // seq its intent covers: an R2 error keeps the lineage (review m2). §5.1's comparison is for any other head.
      const own = !!head && (head.put === this.view?.head.put || head.put === this.doubt);
      let next: Head;
      let keep: number;
      if (head && sameTl(head.tl, tl) && (head.seq <= intent || own)) {
        next = { ...head, put: this.stamp(), ...(this.committed ? { layout: "pull" as const } : {}) };
        keep = Math.max(intent, head.seq);
      } else {
        if (!head && tl) console.error("ember: replicated tables: head.json is missing from R2: starting a new lineage, every target reloads a snapshot");
        const gen = Math.max(head?.tl[0] ?? 0, tl?.[0] ?? 0) + 1;
        const fresh: Lineage = [gen, crypto.randomUUID().replaceAll("-", "")];
        this.db.transaction(() => {
          this.setMeta("pub_tl", JSON.stringify(fresh));
          this.setMeta("pub_intent", "0");
        });
        next = { v: 1, tl: fresh, seq: 0, at: this.now(), put: this.stamp(), ...(this.committed ? { layout: "pull" as const } : {}), groups: {} };
        keep = 0;
      }
      if (await this.putHead(next, obj ? obj.etag : null)) {
        this.fenceIntent = keep;
        this.doubt = null;
        this.booted = true;
        this.repair.clear();
        this.repairAt = 0; // the boot's object check (§5.3)
        this.db.transaction(() => this.reconcile(next, null));
        this.unsettled.clear();
        return;
      }
    }
    throw new Error("replicated tables: the head kept changing during the boot check (another writer?)");
  }

  /** One alarm turn: boot check, repair check, publish, GC. One at a time; failures back off. */
  turn(): Promise<TurnResult> {
    if (this.running) return this.running;
    const run = this.runTurn().finally(() => {
      this.running = null;
    });
    this.running = run;
    return run;
  }

  private async runTurn(): Promise<TurnResult> {
    const out: TurnResult = { puts: 0, snapshots: 0, deltas: 0, merged: 0, collected: 0, published: false, tableReads: 0, heldBytes: 0, deferred: 0 };
    this.dueAt = null;
    try {
      if (!this.booted || this.anew) await this.bootCheck();
      const hourly = this.repairAt <= this.now();
      if (hourly) await this.checkObjects();
      await this.publish(out);
      await this.collect(out);
      if (hourly) await this.hourly?.().catch((e: unknown) => console.error("ember: replicated tables: the hourly sweep of the failing shards' objects failed", e));
      this.failures = 0;
      this.lastError = null;
    } catch (e) {
      this.failures++;
      this.lastError = e instanceof Error ? e.message : String(e);
      if (!this.logged) {
        this.logged = true;
        console.error("ember: replicated tables: publish failed (retrying with backoff)", e);
      }
      this.schedule(this.now() + Math.min(BACKOFF_MAX_MS, 1_000 * 2 ** (this.failures - 1)));
    }
    return out;
  }

  /**
   * §5.3: HEAD every object the head names (at boot, then hourly); a group with one missing, or whose stored size is not
   * the head's (truncated or replaced), gets a snapshot. A corrupt object of the right size is found when it is read
   * (merging) and repaired the same way.
   */
  private async checkObjects(): Promise<void> {
    const h = this.view!.head;
    for (const [g, e] of Object.entries(h.groups)) {
      for (const ref of [...e.snap.chunks, ...e.deltas, ...e.older]) {
        const o = await this.bucket.head(ref.key);
        if (!o || o.size !== ref.bytes) {
          this.repair.add(g);
          break;
        }
      }
    }
    this.repairAt = this.now() + REPAIR_EVERY_MS;
    if (this.repair.size) this.schedule(this.now());
  }

  /**
   * The ledger after a head was written: objects it does not name are unreferenced from now (§4.3 step 6), and the
   * groups' mirror follows it. After a fence (`prev` null) every live ledger row and group row is checked; after a
   * publish only the keys the previous head named or written since it (turns that failed before their head included),
   * and the groups that changed.
   */
  private reconcile(h: Head, prev: Head | null, written: Iterable<string> = []): void {
    const keep = headKeys(h);
    const now = this.now();
    const candidates = prev ? [...headKeys(prev), ...written] : rows(this.db, `SELECT key FROM ${OBJECTS_TABLE} WHERE unref_at IS NULL`).map((r) => String(r.key));
    for (const k of candidates) if (!keep.has(k)) this.db.exec(`UPDATE ${OBJECTS_TABLE} SET unref_at = ? WHERE key = ? AND unref_at IS NULL`, now, k);
    if (!prev) this.db.exec(`DELETE FROM ${GROUPS_TABLE}`);
    for (const g of Object.keys(prev?.groups ?? {})) if (!h.groups[g]) this.db.exec(`DELETE FROM ${GROUPS_TABLE} WHERE g = ?`, g);
    for (const [g, e] of Object.entries(h.groups)) {
      if (prev && JSON.stringify(prev.groups[g]) === JSON.stringify(e)) continue;
      const bytes = [...e.snap.chunks, ...e.deltas].reduce((n, o) => n + o.bytes, 0);
      this.db.exec(
        `INSERT INTO ${GROUPS_TABLE} (g, kinds, set_hash, seq, base, last_at, deltas, bytes, rows) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (g) DO UPDATE SET kinds = excluded.kinds, set_hash = excluded.set_hash, seq = excluded.seq, base = excluded.base, last_at = excluded.last_at, deltas = excluded.deltas, bytes = excluded.bytes, rows = excluded.rows`,
        g, JSON.stringify(e.kinds), e.set, e.seq, e.base, h.at, e.deltas.length, bytes, e.snap.rows,
      );
    }
    this.gcAt = undefined;
  }

  private readGcAt(): number | null {
    const r = rows(this.db, `SELECT MIN(unref_at) AS m FROM ${OBJECTS_TABLE} WHERE unref_at IS NOT NULL`)[0];
    return r?.m === null || r?.m === undefined ? null : Number(r.m) + this.graceMs;
  }

  /** §4.3 step 7: objects unreferenced for longer than the grace are deleted, then their ledger rows. */
  private async collect(out: TurnResult): Promise<void> {
    const keys = rows(this.db, `SELECT key FROM ${OBJECTS_TABLE} WHERE unref_at IS NOT NULL AND unref_at <= ? ORDER BY unref_at LIMIT 1000`, this.now() - this.graceMs).map((r) => String(r.key));
    if (keys.length) {
      await this.bucket.delete(keys);
      this.db.transaction(() => {
        for (const k of keys) this.db.exec(`DELETE FROM ${OBJECTS_TABLE} WHERE key = ? AND unref_at IS NOT NULL`, k);
      });
      out.collected = keys.length;
    }
    this.gcAt = undefined;
  }

  /** A turn's publish (§4.3). */
  private async publish(out: TurnResult): Promise<void> {
    const head = this.view!.head;
    const m = this.manifest();
    const groups = this.groups();
    const tl = head.tl;
    const now = this.now();

    // ---- synchronous: the cut, the gap check, the log range and the snapshots' rows, then the intent
    const cut = currentSeq(this.db);
    const minRow = rows(this.db, `SELECT MIN(seq) AS m FROM ${BROADCAST_LOG}`)[0]?.m;
    // B1: the log must still hold every seq in (head.seq, cut]; something else collected it otherwise.
    const gap = cut > head.seq && (minRow === null || minRow === undefined || Number(minRow) > head.seq + 1);
    const entries = new Map<string, string[]>();
    const lastRow = new Map<string, number>();
    if (cut > head.seq && !gap) {
      const byTable = new Map<string, GroupDef[]>();
      for (const g of groups) for (const t of g.tables) byTable.set(t, [...(byTable.get(t) ?? []), g]);
      for (const r of rows(this.db, `SELECT seq, tbl, sid, op, doc FROM ${BROADCAST_LOG} WHERE seq > ? AND seq <= ? ORDER BY seq`, head.seq, cut)) {
        const seq = Number(r.seq);
        for (const g of byTable.get(String(r.tbl)) ?? []) {
          let l = entries.get(g.g);
          if (!l) entries.set(g.g, (l = []));
          l.push(deltaLine(seq, String(r.tbl), String(r.sid), String(r.op), typeof r.doc === "string" ? r.doc : null));
          lastRow.set(g.g, seq);
        }
      }
    }
    // Snapshot rows (review M2): read here, at the cut, one table at a time and each table once per turn (a table without
    // `to` is in every group). Once `turnBytes` are held, the groups still waiting for a snapshot wait for the next turn.
    const lines = new Map<string, { lines: string[]; bytes: number }>();
    let held = 0;
    const read = (t: string): { lines: string[]; bytes: number } => {
      const known = lines.get(t);
      if (known) return known;
      const r = { lines: [] as string[], bytes: 0 };
      for (const row of tableRows(this.db, m, t)) {
        const doc = stringify(row.doc);
        r.lines.push(`{"t":${JSON.stringify(row.table)},"id":${JSON.stringify(String(row.id))},"op":"upsert","doc":${doc}}`);
        r.bytes += utf8Length(doc);
        held += utf8Length(r.lines[r.lines.length - 1]!) + 1;
      }
      lines.set(t, r);
      out.tableReads++;
      out.heldBytes = Math.max(out.heldBytes, held);
      return r;
    };
    const count = (t: string): number => lines.get(t)?.lines.length ?? countRows(this.db, t);
    type Plan = { def: GroupDef; prev: HeadGroup | undefined; snap: { seq: number; rows: number } | null; delta: { from: number; to: number; text: string } | null; keepOlder: boolean };
    const plans: Plan[] = [];
    for (const def of groups) {
      const prev = head.groups[def.g];
      const gl = entries.get(def.g);
      const own = !!prev && !gap;
      const delta = own && gl?.length ? { from: prev.seq, to: lastRow.get(def.g)!, text: gl.join("\n") } : null;
      const deltaBytes = prev ? prev.deltas.reduce((n, d) => n + d.bytes, 0) : 0;
      const snapBytes = prev ? prev.snap.chunks.reduce((n, c) => n + c.bytes, 0) : 0;
      const tooBig = !!prev && deltaBytes > Math.max(SNAPSHOT_MIN_DELTA_BYTES, snapBytes / 2);
      const repair = this.repair.has(def.g);
      // A new group or a gap cannot do without its snapshot; a repair or a compaction can wait for it.
      const required = !prev || gap;
      let snap: Plan["snap"] = null;
      if (required || repair || tooBig) {
        const big = this.oversize.get(def.g);
        if (big && big.retryAt > now) {
          // m4: above the cap; checked again hourly.
        } else if (def.tables.some((t) => !lines.has(t)) && held >= this.turnBytes) {
          out.deferred++;
        } else {
          // The snapshot's version: the group's last row when it is known (its entry, then this turn's rows), else the cut.
          const v = own ? (delta ? delta.to : prev.seq) : cut;
          const n = def.tables.reduce((x, t) => x + count(t), 0);
          const bytes = n > this.cap.maxRows ? null : def.tables.reduce((x, t) => x + read(t).bytes, 0);
          if (bytes === null || bytes > GROUP_MAX_BYTES) {
            if (!big) console.error(`ember: replicated tables: the group of ${def.tables.join(", ")} holds ${n} rows${bytes === null ? "" : ` and ${bytes} bytes`}, above the cap of ${this.cap.maxRows} rows or ${GROUP_MAX_BYTES} bytes: it is left out of the head (a deploy made it so; reduce it, or split its tables by \`to\`)`);
            this.oversize.set(def.g, { tables: def.tables, rows: n, bytes, retryAt: now + REPAIR_EVERY_MS });
          } else {
            snap = { seq: v, rows: n };
            if ((n > this.cap.maxRows / 2 || bytes > GROUP_MAX_BYTES / 2) && !this.large.has(def.g)) {
              this.large.add(def.g);
              console.warn(`ember: replicated tables: the group of ${def.tables.join(", ")} holds ${n} rows and ${bytes} bytes, over half the cap of ${this.cap.maxRows} rows or ${GROUP_MAX_BYTES} bytes: a commit that grows it past the cap is refused, and a shard that loads it whole answers nothing else for some seconds`);
            }
          }
        }
        // Without its snapshot, a new or gapped group stays out of the head; its targets wait for it (§6).
        if (!snap && required) continue;
      }
      // A compaction keeps the chain it replaces as `older`, this turn's delta included; a repair or a gap cannot (an
      // object or rows are gone), and a new group has none.
      const keepOlder = !!snap && tooBig && !repair;
      plans.push({ def, prev, snap, delta: snap && !keepOlder ? null : delta, keepOlder });
    }
    for (const g of this.oversize.keys()) if (!groups.some((x) => x.g === g)) this.oversize.delete(g);
    if (out.deferred) this.schedule(now);
    const changed = plans.some((p) => p.snap || p.delta) || Object.keys(head.groups).some((g) => !plans.some((p) => p.def.g === g));
    // A layout committed since the head was written: one head PUT carries the marker (resume waits for it, D-73).
    if (cut === head.seq && !changed && (head.layout === "pull" || !this.committed)) return;
    // I-r2: the intent is committed before any PUT, with a value no larger than the log's seq now.
    this.db.transaction(() => this.setMeta("pub_intent", String(cut)));

    // ---- asynchronous: write the objects one at a time (each joined, encoded, put, then dropped), merge, the head
    const write = async (o: { key: string; g: string; kind: "snap" | "delta"; from: number; to: number }, text: string): Promise<ObjectRef> => {
      const enc = await encodeObject(text);
      // The ledger row before the PUT: an object R2 holds is always in the ledger (GC finds it).
      this.db.transaction(() =>
        this.db.exec(
          `INSERT INTO ${OBJECTS_TABLE} (key, g, kind, tl, from_seq, to_seq, bytes, sha256, created_at, unref_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT (key) DO UPDATE SET unref_at = NULL`,
          o.key, o.g, o.kind, JSON.stringify(tl), o.from, o.to, enc.body.length, enc.sha256, now,
        ),
      );
      await this.bucket.put(o.key, enc.body);
      this.unsettled.add(o.key);
      out.puts++;
      return { key: o.key, bytes: enc.body.length, sha256: enc.sha256 };
    };
    // A table's lines are dropped once the last group snapshotting it is written.
    const users = new Map<string, number>();
    for (const p of plans) if (p.snap) for (const t of p.def.tables) users.set(t, (users.get(t) ?? 0) + 1);
    const groupsOut: Record<string, HeadGroup> = {};
    for (const p of plans) {
      const g = p.def.g;
      const d: DeltaRef | null = p.delta ? { ...(await write({ key: deltaKey(g, tl, this.boot, p.delta.from, p.delta.to), g, kind: "delta", from: p.delta.from, to: p.delta.to }, p.delta.text)), from: p.delta.from, to: p.delta.to, at: now } : null;
      if (p.snap) {
        const seq = p.snap.seq;
        const n = ++this.snaps;
        const chunks: ObjectRef[] = [];
        let i = 0;
        for (const text of chunkLines(p.def.tables.map((t) => lines.get(t)!.lines))) chunks.push(await write({ key: snapKey(g, tl, this.boot, seq, n, i++), g, kind: "snap", from: seq, to: seq }, text));
        for (const t of p.def.tables) {
          const left = users.get(t)! - 1;
          users.set(t, left);
          if (!left) lines.delete(t);
        }
        const chain = p.keepOlder && p.prev ? [...p.prev.deltas, ...(d ? [d] : [])] : [];
        groupsOut[g] = { set: g, kinds: p.def.kinds, seq, base: seq, snap: { seq, rows: p.snap.rows, chunks }, deltas: [], retainFrom: chain.length ? p.prev!.base : seq, older: chain };
        this.oversize.delete(g);
        out.snapshots++;
      } else {
        const prev = p.prev!;
        groupsOut[g] = { ...prev, kinds: p.def.kinds, seq: d ? d.to : prev.seq, deltas: d ? [...prev.deltas, d] : prev.deltas };
      }
      if (d) out.deltas++;
    }
    // §4.3 step 5: past MAX_DELTAS, the oldest are merged into one (the last op per row, with its own seq). Review M1: a
    // group whose merge cannot read an input waits alone; the other groups publish. A lost or corrupt input (§5.3) is
    // that group's repair at the next turn, at once; an R2 error reading it, a merge at a later turn. Its chain stays
    // whole meanwhile, a few deltas past MAX_DELTAS.
    let repairNext = false;
    for (const [g, e] of Object.entries(groupsOut)) {
      if (e.deltas.length <= MAX_DELTAS) continue;
      const take = e.deltas.slice(0, e.deltas.length - MAX_DELTAS / 2);
      const last = new Map<string, ObjectLine>();
      let fault: "lost" | "unread" | null = null;
      for (const ref of take) {
        let body: ArrayBuffer;
        try {
          const obj = await this.bucket.get(ref.key);
          if (!obj) {
            fault = "lost";
            break;
          }
          body = await obj.arrayBuffer();
        } catch {
          fault = "unread";
          break;
        }
        let ls: ObjectLine[];
        try {
          ls = await decodeObject(body, ref.sha256);
        } catch {
          fault = "lost"; // corrupt: as lost
          break;
        }
        for (const l of ls) {
          const k = `${l.t}\0${l.id}`;
          last.delete(k);
          last.set(k, l);
        }
      }
      if (fault === "lost") {
        console.error(`ember: replicated tables: a delta of the group of ${groups.find((x) => x.g === g)?.tables.join(", ") ?? g} is missing or corrupt in R2: snapshotting that group`);
        this.repair.add(g);
        repairNext = true;
      }
      if (fault) continue;
      const merged = [...last.values()].sort((a, b) => a.s! - b.s!);
      const from = take[0]!.from;
      const to = take[take.length - 1]!.to;
      const ref = await write({ key: deltaKey(g, tl, this.boot, from, to), g, kind: "delta", from, to }, merged.map(encodeLine).join("\n"));
      e.deltas = [{ ...ref, from, to, at: now }, ...e.deltas.slice(take.length)];
      out.merged++;
    }

    // ---- the head, under CAS
    const next: Head = { v: 1, tl, seq: cut, at: now, put: this.stamp(), ...(this.committed ? { layout: "pull" as const } : {}), groups: groupsOut };
    await this.beforeHeadPut?.();
    let ok: boolean;
    try {
      ok = await this.putHead(next, this.view!.etag);
    } catch (e) {
      // The PUT's outcome is unknown: check the head again; finding this stamp there, it is this incarnation's (m2).
      this.doubt = next.put;
      this.booted = false;
      throw e;
    }
    out.puts++;
    if (!ok) {
      // Another writer (§4.1): re-run the boot check and its fence at the next turn, which comes at once.
      this.booted = false;
      this.schedule(this.now());
      throw new Error("replicated tables: the head changed under the publisher (CAS failed): checking the lineage again");
    }
    out.published = true;
    for (const p of plans) if (p.snap) this.repair.delete(p.def.g);
    if (repairNext) this.schedule(this.now());
    this.db.transaction(() => {
      this.reconcile(next, head, this.unsettled);
      // The log's GC (§4.3): up to the head just written, in this incarnation, after its boot check, and only once the
      // layout is committed (D-73) and no push row remains (A-M3): before it, push still reads the log, an abort hands
      // it back to push whole, and a push deployed again over rows not yet deleted delivers from where each stopped.
      if (this.committed && !this.pushRowsLeft()) this.db.exec(`DELETE FROM ${BROADCAST_LOG} WHERE seq <= ?`, next.seq);
    });
    this.unsettled.clear();
  }

  /**
   * §11.3 step 5: each group's objects re-read from R2 (snapshot, then its deltas) against the tables now, both as
   * `{ rows, DocSetHash }` of `{ t, doc }`. Ready only once the head names the log's last seq: with replicated writes
   * paused, the tables are then the state at `head.seq`.
   */
  async verify(): Promise<VerifyResult> {
    const h = this.view?.head;
    if (!this.booted || !h) return { ready: false, reason: "the publisher has not booted yet (its first turn runs in the alarm)", lineage: this.lineage() };
    const cut = currentSeq(this.db);
    if (h.seq !== cut) return { ready: false, reason: `the head is at seq ${h.seq}, the log at ${cut}: a publish is pending`, lineage: h.tl };
    const m = this.manifest();
    const groups: VerifyGroup[] = [];
    for (const def of this.groups()) {
      const src = new DocSetHash();
      for (const t of def.tables) for (const r of tableRows(this.db, m, t)) src.add({ t, doc: r.doc });
      const source = { rows: src.count, hash: src.sum };
      const e = h.groups[def.g];
      if (!e) {
        // Not oversize: its snapshot waits for a later turn (`turnBytes`), so the verify waits with it (A-m1).
        if (!this.oversize.has(def.g)) return { ready: false, reason: `group ${def.g}'s snapshot is pending (a later turn writes it)`, lineage: h.tl };
        groups.push({ g: def.g, tables: def.tables, source, r2: null, match: false });
        continue;
      }
      // What a target's switch applies: the snapshot, then the chain from its seq (replicated-pull.ts `decide`).
      const chain = chainFrom(e, e.snap.seq);
      if (!chain) {
        groups.push({ g: def.g, tables: def.tables, source, r2: null, match: false });
        continue;
      }
      const docs = new Map<string, ObjectLine>();
      for (const ref of [...e.snap.chunks, ...chain]) {
        const obj = await this.bucket.get(ref.key);
        if (!obj) throw new Error(`replicated tables: ${ref.key}, named by the head, is missing from R2`);
        for (const l of await decodeObject(await obj.arrayBuffer(), ref.sha256)) {
          const k = `${l.t}\0${l.id}`;
          if (l.op === "delete") docs.delete(k);
          else docs.set(k, l);
        }
      }
      const r2h = new DocSetHash();
      for (const l of docs.values()) r2h.add({ t: l.t, doc: l.doc ?? {} });
      const r2 = { rows: r2h.count, hash: r2h.sum };
      groups.push({ g: def.g, tables: def.tables, source, r2, match: r2.rows === source.rows && r2.hash === source.hash });
    }
    return { ready: true, lineage: h.tl, seq: h.seq, match: groups.every((x) => x.match), groups };
  }

  /** The admin status's `publish` (§11.4 row 6): from the head this incarnation read or wrote, else the ledger's mirror. */
  status(): PublishStatus {
    this.ensureTables();
    const groups = this.groups();
    const oversize = [...this.oversize].filter(([g]) => groups.some((x) => x.g === g)).map(([g, o]) => ({ g, tables: o.tables, rows: o.rows, bytes: o.bytes, maxRows: this.cap.maxRows, maxBytes: GROUP_MAX_BYTES }));
    const h = this.view?.head;
    if (h) {
      return {
        layout: this.committed ? "pull" : "migrating",
        lineage: h.tl,
        seq: h.seq,
        intent: this.intent(),
        publishedAt: h.at,
        groups: Object.entries(h.groups).map(([g, e]) => ({ g, kinds: e.kinds, seq: e.seq, base: e.base, deltas: e.deltas.length, bytes: [...e.snap.chunks, ...e.deltas].reduce((n, o) => n + o.bytes, 0), rows: e.snap.rows })),
        oversize,
        lastError: this.lastError,
      };
    }
    const gs = rows(this.db, `SELECT * FROM ${GROUPS_TABLE} ORDER BY g`);
    return {
      layout: this.committed ? "pull" : "migrating",
      lineage: this.lineage(),
      seq: null,
      intent: this.intent(),
      publishedAt: gs.length ? Math.max(...gs.map((r) => Number(r.last_at))) : null,
      groups: gs.map((r) => ({ g: String(r.g), kinds: JSON.parse(String(r.kinds)) as string[], seq: Number(r.seq), base: Number(r.base), deltas: Number(r.deltas), bytes: Number(r.bytes), rows: Number(r.rows) })),
      oversize,
      lastError: this.lastError,
    };
  }
}
