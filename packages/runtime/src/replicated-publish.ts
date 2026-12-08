// `.replicated()` tables published to R2 (#220 slice 1, docs/design/replicated-snapshots.md §4–§5): `global:main`'s
// side of the pull layout. Inert outside tests: the Shard builds a `Publisher` only under `REPLICAS_TEST_FLAG`, a Vitest
// build-time constant (never a Worker var or secret), and only with the `EMBER_REPLICAS` binding (note D-r15, §13).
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

import { EmberError, replicatedSnapshot, replicatedTablesOf, replicatedVersion, type RowChange, type SchemaManifest, type SqlDriver } from "@freecorps/ember-server";
import { BROADCAST_LOG, currentSeq, ensureBroadcastTables } from "./replicated.ts";
import { parse, stringify } from "./wire.ts";

declare const __EMBER_REPLICAS_TEST__: boolean | undefined;

/**
 * The slice-1/2 test flag (note D-r15, §13): a Vitest build-time constant (`define` in this package's vitest.config.ts),
 * never a Worker var or secret, so no deployed Worker carries it. Off, no Shard publishes, whatever its bindings.
 */
export const REPLICAS_TEST_FLAG: boolean = typeof __EMBER_REPLICAS_TEST__ === "boolean" && __EMBER_REPLICAS_TEST__;

/** @internal Tests only, read only under `REPLICAS_TEST_FLAG`: knobs a test lowers to reach them. */
export const replicasTest: {
  /** The objects' GC grace in place of `GC_GRACE_MS`. */
  graceMs?: number | undefined;
  /** The debounce in place of `PUBLISH_DEBOUNCE_MS`. */
  debounceMs?: number | undefined;
  /** The cap's rows in place of `GROUP_MAX_ROWS` (a test reaches it with a few rows). */
  maxRows?: number | undefined;
  /** Called between the objects' PUTs and the head's (a test holds or fails the turn there). */
  beforeHeadPut?: (() => Promise<void>) | undefined;
} = {};

export const PUBLISH_PREFIX = "rep/v1/";
export const HEAD_KEY = `${PUBLISH_PREFIX}head.json`;
/** A group's cap in the pull layout (Q6): a snapshot is read and written in one turn. */
export const GROUP_MAX_ROWS = 20_000;
export const GROUP_MAX_BYTES = 32 * 1024 * 1024;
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
export interface Head {
  v: 1;
  tl: Lineage;
  /** The publish cut, bounded by `intent` (§5.1). */
  seq: number;
  at: number;
  /** Boot id and counter, fresh in every head PUT (D-r3). */
  put: string;
  groups: Record<string, HeadGroup>;
}

const sameTl = (a: Lineage | null, b: Lineage | null) => !!a && !!b && a[0] === b[0] && a[1] === b[1];
const named = (g: HeadGroup): string[] => [...g.snap.chunks.map((c) => c.key), ...g.deltas.map((d) => d.key), ...g.older.map((d) => d.key)];
/** Every key a head names. */
export const headKeys = (h: Head): Set<string> => new Set(Object.values(h.groups).flatMap(named));

function parseHead(text: string): Head {
  const h = JSON.parse(text) as Head;
  if (h?.v !== 1 || !Array.isArray(h.tl) || typeof h.seq !== "number" || typeof h.groups !== "object" || h.groups === null) throw new Error("replicated tables: head.json is not a v1 head");
  return h;
}

// ------------------------------------------------------------------------------------------------ groups

export interface GroupDef {
  g: string;
  kinds: string[];
  tables: string[];
}

/**
 * The set groups of a manifest (D-r5): every kind a `to` names, plus `"*"` for the kinds no `to` names (they receive
 * the tables without `to`). Kinds whose tables are the same share a group; a kind that receives nothing has none.
 */
export function replicatedGroups(m: Manifest): GroupDef[] {
  const all = replicatedTablesOf(m);
  const kinds = new Set<string>();
  for (const t of all) for (const k of m.tables[t]!.replicated?.to ?? []) kinds.add(k);
  const byTables = new Map<string, GroupDef>();
  for (const kind of [...[...kinds].sort(), "*"]) {
    const tables = all.filter((t) => {
      const to = m.tables[t]!.replicated?.to;
      return kind === "*" ? !to : !to || to.includes(kind);
    });
    if (!tables.length) continue;
    const id = tables.join("\0");
    const known = byTables.get(id);
    if (known) known.kinds.push(kind);
    else byTables.set(id, { g: replicatedVersion({ tables: Object.fromEntries(tables.map((t) => [t, m.tables[t]!])) }), kinds: [kind], tables });
  }
  return [...byTables.values()];
}

/** Every row of a group's tables, oldest first, as `replicatedSnapshot` reads them (one synchronous pass). */
function groupRows(db: Db, m: Manifest, g: GroupDef) {
  const sub = { tables: Object.fromEntries(g.tables.map((t) => [t, m.tables[t]!])) };
  // Every table of the subset is received by "*" (no `to`) or by the group's first named kind.
  return replicatedSnapshot((sql, ...p) => rows(db, sql, ...p), sub, g.kinds[0]!);
}

// ------------------------------------------------------------------------------------------------ codec

/** One line of an object (§4.2): a delta line carries `s`, a snapshot line does not. */
export type ObjectLine = { s?: number; t: string; id: string; op: "upsert" | "delete"; doc?: Record<string, unknown> };

/** A delta line from a log row, its `doc` kept as the log's own text (no re-encoding). */
const deltaLine = (seq: number, table: string, id: string, op: string, doc: string | null): string =>
  op === "delete" ? `{"s":${seq},"t":${JSON.stringify(table)},"id":${JSON.stringify(id)},"op":"delete"}` : `{"s":${seq},"t":${JSON.stringify(table)},"id":${JSON.stringify(id)},"op":"upsert","doc":${doc ?? "{}"}}`;
export const encodeLine = (l: ObjectLine): string => stringify(l);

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
  const raw = await pipe(body instanceof Uint8Array ? body : new Uint8Array(body), new DecompressionStream("gzip"));
  if (hex(await crypto.subtle.digest("SHA-256", raw)) !== sha256) throw new Error("replicated tables: an object's SHA-256 does not match its head");
  const text = new TextDecoder().decode(raw);
  return text ? text.split("\n").map((l) => parse(l) as ObjectLine) : [];
}

/** Splits lines into chunks of at most `CHUNK_MAX_ROWS` lines and `CHUNK_MAX_BYTES` of text. */
export function chunkLines(lines: readonly string[]): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let size = 0;
  for (const l of lines) {
    if (cur.length && (cur.length >= CHUNK_MAX_ROWS || size + l.length + 1 > CHUNK_MAX_BYTES)) {
      out.push(cur.join("\n"));
      cur = [];
      size = 0;
    }
    cur.push(l);
    size += l.length + 1;
  }
  if (cur.length || !out.length) out.push(cur.join("\n"));
  return out;
}

const snapKey = (g: string, tl: Lineage, boot: string, seq: number, i: number) => `${PUBLISH_PREFIX}snap/${g}/${tl[0]}-${tl[1]}/${boot}/${seq}/${i}.ndjson.gz`;
const deltaKey = (g: string, tl: Lineage, boot: string, from: number, to: number) => `${PUBLISH_PREFIX}delta/${g}/${tl[0]}-${tl[1]}/${boot}/${from}-${to}.ndjson.gz`;

// ------------------------------------------------------------------------------------------------ the bucket

/** What the publisher uses of an R2 bucket (`EMBER_REPLICAS`); tests pass a fake with MD5 etags and CAS. */
export interface ReplicaBucket {
  get(key: string): Promise<{ etag: string; arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string> } | null>;
  head(key: string): Promise<{ etag: string } | null>;
  put(key: string, value: string | Uint8Array, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }): Promise<{ etag: string } | null>;
  delete(keys: string | string[]): Promise<void>;
}

// ------------------------------------------------------------------------------------------------ the cap

/**
 * Rows and decoded bytes per replicated table, for the cap (D-r11, Q6). Counted once by a scan (the first replicated
 * commit of an incarnation), then moved by each commit's changes. A commit's totals count only once its version is the
 * Shard's: a commit that rolled back leaves them pending, and the next check scans again.
 */
export class CapCounter {
  constructor(private readonly maxRows = GROUP_MAX_ROWS) {}
  private totals: Map<string, { rows: number; bytes: number }> | null = null;
  private pending: { v: number; totals: Map<string, { rows: number; bytes: number }> } | null = null;

  /**
   * Inside the commit's transaction, after its writes: throws `LimitExceeded` when a group it grows ends above the cap.
   * `v` is the commit's version, `committed` the Shard's version before it.
   */
  check(db: Db, m: Manifest, groups: readonly GroupDef[], changes: readonly RowChange[], v: number, committed: number): void {
    if (this.pending) {
      if (committed >= this.pending.v) this.totals = this.pending.totals;
      else this.totals = null; // rolled back: what it counted is unknown, count again
      this.pending = null;
    }
    const delta = new Map<string, { rows: number; bytes: number }>();
    for (const c of changes) {
      if (!m.tables[c.table]?.replicated) continue;
      const d = delta.get(c.table) ?? { rows: 0, bytes: 0 };
      d.rows += (c.after ? 1 : 0) - (c.before ? 1 : 0);
      d.bytes += (c.after ? stringify(c.after).length : 0) - (c.before ? stringify(c.before).length : 0);
      delta.set(c.table, d);
    }
    if (!delta.size) return;
    let after: Map<string, { rows: number; bytes: number }>;
    if (this.totals) {
      after = new Map(this.totals);
      for (const [t, d] of delta) {
        const cur = after.get(t) ?? { rows: 0, bytes: 0 };
        after.set(t, { rows: cur.rows + d.rows, bytes: cur.bytes + d.bytes });
      }
    } else {
      // The scan sees this commit's writes already (it runs inside its transaction).
      after = new Map();
      for (const t of replicatedTablesOf(m)) {
        const tot = { rows: 0, bytes: 0 };
        for (const r of groupRows(db, m, { g: "", kinds: [m.tables[t]!.replicated?.to?.[0] ?? "*"], tables: [t] })) {
          tot.rows++;
          tot.bytes += stringify(r.doc).length;
        }
        after.set(t, tot);
      }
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
    this.pending = { v, totals: after };
  }
}

// ------------------------------------------------------------------------------------------------ the publisher

export interface PublishStatus {
  layout: "pull";
  lineage: Lineage | null;
  seq: number;
  publishedAt: number | null;
  groups: Array<{ g: string; kinds: string[]; seq: number; base: number; deltas: number; bytes: number; rows: number }>;
  lastError: string | null;
}

export interface PublisherOptions {
  bucket: ReplicaBucket;
  db: Db;
  manifest: () => Manifest;
  now?: () => number;
  graceMs?: number | undefined;
  debounceMs?: number | undefined;
  maxRows?: number | undefined;
  /** Between the objects' PUTs and the head's: tests only. */
  beforeHeadPut?: (() => Promise<void>) | undefined;
}

/** What a turn wrote to R2 (tests count it: ≤ groups touched + 1 class A operations without snapshots or merges). */
export interface TurnResult {
  puts: number;
  snapshots: number;
  deltas: number;
  merged: number;
  collected: number;
  published: boolean;
}

/** `global:main`'s publisher (one per object instance). `turn` runs in its alarm, one at a time. */
export class Publisher {
  readonly bucket: ReplicaBucket;
  private readonly db: Db;
  private readonly manifest: () => Manifest;
  private readonly now: () => number;
  private readonly graceMs: number;
  private readonly debounceMs: number;
  private readonly beforeHeadPut: (() => Promise<void>) | undefined;
  /** This boot's id (D-r4): in every object key and every head stamp. New at each boot check. */
  private boot = "";
  private stamps = 0;
  private booted = false;
  /** The head as last read or written, and its etag (the CAS's). */
  private view: { head: Head; etag: string } | null = null;
  /** `intent` at the last successful fence: a later boot check compares the head with it (§5.1). */
  private fenceIntent: number | null = null;
  /** Groups whose named objects R2 lost: snapshotted at the next publish (§5.3). */
  private readonly repair = new Set<string>();
  private repairAt = 0;
  private dueAt: number | null = null;
  private gcAt: number | null | undefined = undefined;
  private failures = 0;
  private logged = false;
  private running: Promise<TurnResult> | null = null;
  lastError: string | null = null;
  readonly cap: CapCounter;
  private groupsMemo: { m: Manifest; groups: GroupDef[] } | null = null;

  constructor(o: PublisherOptions) {
    this.bucket = o.bucket;
    this.db = o.db;
    this.manifest = o.manifest;
    this.now = o.now ?? Date.now;
    this.graceMs = o.graceMs ?? GC_GRACE_MS;
    this.debounceMs = o.debounceMs ?? PUBLISH_DEBOUNCE_MS;
    this.beforeHeadPut = o.beforeHeadPut;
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
    this.booted = false;
    this.boot = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    this.stamps = 0;
    for (let attempt = 0; attempt < FENCE_ATTEMPTS; attempt++) {
      const obj = await this.bucket.get(HEAD_KEY);
      const head = obj ? parseHead(await obj.text()) : null;
      const tl = this.lineage();
      // After a CAS failure in this incarnation, compare with the intent of the last successful fence (§5.1).
      const intent = this.fenceIntent ?? this.intent();
      let next: Head;
      let keep: number;
      if (head && sameTl(head.tl, tl) && head.seq <= intent) {
        next = { ...head, put: this.stamp() };
        keep = intent;
      } else {
        if (!head && tl) console.error("ember: replicated tables: head.json is missing from R2: starting a new lineage, every target reloads a snapshot");
        const gen = Math.max(head?.tl[0] ?? 0, tl?.[0] ?? 0) + 1;
        const fresh: Lineage = [gen, crypto.randomUUID().replaceAll("-", "")];
        this.db.transaction(() => {
          this.setMeta("pub_tl", JSON.stringify(fresh));
          this.setMeta("pub_intent", "0");
        });
        next = { v: 1, tl: fresh, seq: 0, at: this.now(), put: this.stamp(), groups: {} };
        keep = 0;
      }
      if (await this.putHead(next, obj ? obj.etag : null)) {
        this.fenceIntent = keep;
        this.booted = true;
        this.repair.clear();
        this.repairAt = 0; // the boot's object check (§5.3)
        this.db.transaction(() => this.reconcile(next));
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
    const out: TurnResult = { puts: 0, snapshots: 0, deltas: 0, merged: 0, collected: 0, published: false };
    this.dueAt = null;
    try {
      if (!this.booted) await this.bootCheck();
      if (this.repairAt <= this.now()) await this.checkObjects();
      await this.publish(out);
      await this.collect(out);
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

  /** §5.3: HEAD every object the head names (at boot, then hourly); a group with a missing one gets a snapshot. */
  private async checkObjects(): Promise<void> {
    const h = this.view!.head;
    for (const [g, e] of Object.entries(h.groups)) {
      for (const key of named(e)) {
        if (!(await this.bucket.head(key))) {
          this.repair.add(g);
          break;
        }
      }
    }
    this.repairAt = this.now() + REPAIR_EVERY_MS;
    if (this.repair.size) this.schedule(this.now());
  }

  /** The ledger after a head was written: objects it does not name are unreferenced from now (§4.3 step 6). */
  private reconcile(h: Head): void {
    const keep = headKeys(h);
    const now = this.now();
    for (const r of rows(this.db, `SELECT key FROM ${OBJECTS_TABLE} WHERE unref_at IS NULL`)) {
      if (!keep.has(String(r.key))) this.db.exec(`UPDATE ${OBJECTS_TABLE} SET unref_at = ? WHERE key = ?`, now, String(r.key));
    }
    this.db.exec(`DELETE FROM ${GROUPS_TABLE}`);
    for (const [g, e] of Object.entries(h.groups)) {
      const bytes = [...e.snap.chunks, ...e.deltas].reduce((n, o) => n + o.bytes, 0);
      this.db.exec(`INSERT INTO ${GROUPS_TABLE} (g, kinds, set_hash, seq, base, last_at, deltas, bytes, rows) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, g, JSON.stringify(e.kinds), e.set, e.seq, e.base, h.at, e.deltas.length, bytes, e.snap.rows);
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
    const dropped = Object.keys(head.groups).filter((g) => !groups.some((x) => x.g === g));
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
    type Plan = { def: GroupDef; prev: HeadGroup | undefined; snap: { seq: number; lines: string[] } | null; delta: { from: number; to: number; text: string } | null; keepOlder: boolean };
    const plans: Plan[] = [];
    for (const def of groups) {
      const prev = head.groups[def.g];
      const lines = entries.get(def.g);
      const own = !!prev && !gap;
      const delta = own && lines?.length ? { from: prev.seq, to: lastRow.get(def.g)!, text: lines.join("\n") } : null;
      const deltaBytes = prev ? prev.deltas.reduce((n, d) => n + d.bytes, 0) : 0;
      const snapBytes = prev ? prev.snap.chunks.reduce((n, c) => n + c.bytes, 0) : 0;
      const tooBig = !!prev && deltaBytes > Math.max(SNAPSHOT_MIN_DELTA_BYTES, snapBytes / 2);
      const repair = this.repair.has(def.g);
      const snapshot = !prev || gap || repair || tooBig;
      // The snapshot's version: the group's last row when it is known (its entry, then this turn's rows), else the cut.
      const v = own ? (delta ? delta.to : prev.seq) : cut;
      const snap = snapshot ? { seq: v, lines: groupRows(this.db, m, def).map((r) => stringify({ t: r.table, id: String(r.id), op: "upsert", doc: r.doc })) } : null;
      // A compaction keeps the chain it replaces as `older`, this turn's delta included; a repair or a gap cannot (an
      // object or rows are gone), and a new group has none.
      const keepOlder = tooBig && !repair;
      plans.push({ def, prev, snap, delta: snapshot && !keepOlder ? null : delta, keepOlder });
    }
    const changed = plans.some((p) => p.snap || p.delta) || dropped.length > 0;
    if (cut === head.seq && !changed) return;
    // I-r2: the intent is committed before any PUT, with a value no larger than the log's seq now.
    this.db.transaction(() => this.setMeta("pub_intent", String(cut)));

    // ---- asynchronous: encode, merge, write the objects
    type Obj = { key: string; g: string; kind: "snap" | "delta"; from: number; to: number; text: string };
    const objs: Obj[] = [];
    const groupsOut: Record<string, HeadGroup> = {};
    const snapRefs = new Map<string, ObjectRef[]>();
    const deltaRefs = new Map<string, DeltaRef>();
    for (const p of plans) {
      if (p.delta) objs.push({ key: deltaKey(p.def.g, tl, this.boot, p.delta.from, p.delta.to), g: p.def.g, kind: "delta", from: p.delta.from, to: p.delta.to, text: p.delta.text });
      if (p.snap) {
        chunkLines(p.snap.lines).forEach((text, i) => objs.push({ key: snapKey(p.def.g, tl, this.boot, p.snap!.seq, i), g: p.def.g, kind: "snap", from: p.snap!.seq, to: p.snap!.seq, text }));
        if (p.snap.lines.length > GROUP_MAX_ROWS) console.error(`ember: replicated tables: the group of ${p.def.tables.join(", ")} holds ${p.snap.lines.length} rows, above the cap of ${GROUP_MAX_ROWS}`);
      }
    }
    const encoded = await Promise.all(objs.map(async (o) => ({ ...o, ...(await encodeObject(o.text)) })));
    for (const o of encoded) {
      if (o.kind === "snap") snapRefs.set(o.g, [...(snapRefs.get(o.g) ?? []), { key: o.key, bytes: o.body.length, sha256: o.sha256 }]);
      else deltaRefs.set(o.g, { key: o.key, bytes: o.body.length, sha256: o.sha256, from: o.from, to: o.to, at: now });
    }
    for (const p of plans) {
      const d = deltaRefs.get(p.def.g);
      if (p.snap) {
        const chain = p.keepOlder && p.prev ? [...p.prev.deltas, ...(d ? [d] : [])] : [];
        groupsOut[p.def.g] = { set: p.def.g, kinds: p.def.kinds, seq: p.snap.seq, base: p.snap.seq, snap: { seq: p.snap.seq, rows: p.snap.lines.length, chunks: snapRefs.get(p.def.g)! }, deltas: [], retainFrom: chain.length ? p.prev!.base : p.snap.seq, older: chain };
        out.snapshots++;
      } else {
        const prev = p.prev!;
        groupsOut[p.def.g] = { ...prev, kinds: p.def.kinds, seq: d ? d.to : prev.seq, deltas: d ? [...prev.deltas, d] : prev.deltas };
      }
      if (d) out.deltas++;
    }
    // §4.3 step 5: past MAX_DELTAS, the oldest are merged into one (the last op per row, with its own seq).
    for (const [g, e] of Object.entries(groupsOut)) {
      if (e.deltas.length <= MAX_DELTAS) continue;
      const take = e.deltas.slice(0, e.deltas.length - MAX_DELTAS / 2);
      const last = new Map<string, ObjectLine>();
      for (const ref of take) {
        const obj = await this.bucket.get(ref.key);
        if (!obj) throw new Error(`replicated tables: delta ${ref.key} is missing (repaired at the next turn)`);
        for (const l of await decodeObject(await obj.arrayBuffer(), ref.sha256)) {
          const k = `${l.t}\0${l.id}`;
          last.delete(k);
          last.set(k, l);
        }
      }
      const merged = [...last.values()].sort((a, b) => a.s! - b.s!);
      const from = take[0]!.from;
      const to = take[take.length - 1]!.to;
      const key = deltaKey(g, tl, this.boot, from, to);
      const enc = await encodeObject(merged.map(encodeLine).join("\n"));
      encoded.push({ key, g, kind: "delta", from, to, text: "", ...enc });
      e.deltas = [{ key, bytes: enc.body.length, sha256: enc.sha256, from, to, at: now }, ...e.deltas.slice(take.length)];
      out.merged++;
    }
    this.db.transaction(() => {
      for (const o of encoded) {
        this.db.exec(
          `INSERT INTO ${OBJECTS_TABLE} (key, g, kind, tl, from_seq, to_seq, bytes, sha256, created_at, unref_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT (key) DO UPDATE SET unref_at = NULL`,
          o.key, o.g, o.kind, JSON.stringify(tl), o.from, o.to, o.body.length, o.sha256, now,
        );
      }
    });
    for (const o of encoded) await this.bucket.put(o.key, o.body);
    out.puts += encoded.length;

    // ---- the head, under CAS
    const next: Head = { v: 1, tl, seq: cut, at: now, put: this.stamp(), groups: groupsOut };
    await this.beforeHeadPut?.();
    let ok: boolean;
    try {
      ok = await this.putHead(next, this.view!.etag);
    } catch (e) {
      this.booted = false; // the PUT's outcome is unknown: check again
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
    this.db.transaction(() => {
      this.reconcile(next);
      // The log's GC (§4.3): up to the head just written, in this incarnation, after its boot check.
      this.db.exec(`DELETE FROM ${BROADCAST_LOG} WHERE seq <= ?`, next.seq);
    });
  }

  /** The admin status's `publish` (§11.4 row 6): from the head this incarnation wrote, else from the ledger's mirror. */
  status(): PublishStatus {
    this.ensureTables();
    const h = this.view?.head;
    if (h) {
      return {
        layout: "pull",
        lineage: h.tl,
        seq: h.seq,
        publishedAt: h.at,
        groups: Object.entries(h.groups).map(([g, e]) => ({ g, kinds: e.kinds, seq: e.seq, base: e.base, deltas: e.deltas.length, bytes: [...e.snap.chunks, ...e.deltas].reduce((n, o) => n + o.bytes, 0), rows: e.snap.rows })),
        lastError: this.lastError,
      };
    }
    const gs = rows(this.db, `SELECT * FROM ${GROUPS_TABLE} ORDER BY g`);
    return {
      layout: "pull",
      lineage: this.lineage(),
      seq: this.intent(),
      publishedAt: gs.length ? Math.max(...gs.map((r) => Number(r.last_at))) : null,
      groups: gs.map((r) => ({ g: String(r.g), kinds: JSON.parse(String(r.kinds)) as string[], seq: Number(r.seq), base: Number(r.base), deltas: Number(r.deltas), bytes: Number(r.bytes), rows: Number(r.rows) })),
      lastError: this.lastError,
    };
  }
}
