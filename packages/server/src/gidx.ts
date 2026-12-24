// The two sides of a global index over SQL (docs/design/routing.md §3, #248): what the shard that holds the rows keeps
// (`GidxSource`) and what an index bucket keeps (`GidxBucket`). Pure TypeScript over `SqlDriver`: the runtime makes the
// calls, sets the alarms and limits the load; `emberTest` runs the same code. Checked by the model
// (packages/runtime/test/gidx-model) and, against its invariants, by random histories (test/gidx.test.ts).
//
// One index of one shard in one bucket is a **lane**. The shard never sends "insert" or "delete": it sends, for a pair
// (key, row id), whether the row has that key *now*, with the shard's version. So a batch can arrive twice or late and
// the bucket only has to refuse what is older than its mark.
//
// The caller opens the transaction (and the turn guard, #493) around every method that writes, and gives `v`, the
// shard's version: it must have grown with every commit, and it must be the version of the state the call reads.

import { compareBytes, encodeKey } from "@freecorps/ember-values";
import { wellFormed } from "./directory.ts";
import { q, type SqlDriver, type SqlRow, type SqlValue } from "./driver.ts";
import type { GlobalIndexClaimant } from "./global-index.ts";
import { murmur3x86_32 } from "./hash.ts";
import { decodeRow, fieldOf, projectLayout, tableLayout, type Layout } from "./layout.ts";
import type { SchemaManifest } from "./schema.ts";
import { readStorage, selectByIds, type TableStorage } from "./storage.ts";
import type { Doc, RowChange } from "./types.ts";

/** Pairs per batch, and rows per page of a resend. */
export const GIDX_BATCH = 500;
/** Both end at this many bytes of what they read, too: a key may be as long as a row, and the shard has 128 MB. */
export const GIDX_BYTES = 1 << 20;
/** Rows read at once, whatever their length: up to 2 MB each. */
const GIDX_ROWS = 4;
/** Ids of one claimant, and claimants looked at per page of a lookup. */
export const GIDX_IDS = 5;
export const GIDX_PAGE = 100;

/** A row's key in an index. `present` in a batch: whether the row has it at the batch's version. */
export type GidxPair = { key: Uint8Array; id: string };

/** What a lane sends. An `open` starts an epoch of the source in the bucket (first contact, a resend); it is a batch too. */
export type GidxCall = {
  index: string;
  b: number;
  /** The build the shard's env names: the bucket learns it from every call. */
  build: number;
  nonce: string;
  v: number;
  /** The lane has other pairs waiting, or a resend of it is owed or running. */
  more: boolean;
  pairs: Array<GidxPair & { present: boolean }>;
} & ({ kind: "batch"; ep: number } | { kind: "open"; was: string | null });

/** A call as the bucket gets it: the source shard's name, the check value of its secret, and the digest in the place of each key. */
export type GidxMessage = { shard: string; check: string } & (GidxCall extends infer C ? (C extends GidxCall ? Omit<C, "b" | "pairs"> & { pairs: Array<{ dk: Uint8Array; id: string; present: boolean }> } : never) : never);

/**
 * A bucket's answer. `behind`: the batch is not of the source's current epoch, or older than its mark. `unknown`: no such
 * source. `held`: an opening that names the wrong nonce to replace; `nonce` is the right one (null: it has none). `old`: the
 * index was removed since the caller's build. `secret`: the digests are of another secret than the build's. After these two
 * the shard calls `failed`, and the lane waits for another version of it.
 */
export type GidxReply = { ok: true; ep: number } | { ok: false; why: "behind" | "unknown" } | { ok: false; why: "old" } | { ok: false; why: "secret" } | { ok: false; why: "held"; nonce: string | null };

/** A global index as the shard's side needs it. */
export type GidxIndex = {
  id: string;
  /** `"<physical table>.<index>"`. */
  name: string;
  table: string;
  fields: readonly string[];
};

/** Every global index of the schema. */
export function globalIndexesOf(manifest: SchemaManifest): GidxIndex[] {
  return Object.entries(manifest.tables).flatMap(([table, t]) =>
    (t.global ?? []).map((g) => ({ id: g.id, name: `${table}.${g.index}`, table, fields: t.indexes.find((i) => i.kind === "db" && i.name === g.index)!.fields })),
  );
}

/**
 * The key of an index's values, for a lookup too. SQLite keeps U+FFFD in the place of a lone surrogate, so a key has it as
 * well: the document that was written and the row that is read have the same one.
 */
export function gidxKeyOf(values: readonly unknown[]): Uint8Array {
  return encodeKey(values.map((x) => (typeof x === "string" ? wellFormed(x) : x)));
}

/** A document's key in the index, or null when a field is missing (no entry; `null` is a value). */
export function gidxKey(fields: readonly string[], doc: Doc | null | undefined): Uint8Array | null {
  if (!doc) return null;
  const values = fields.map((f) => fieldOf(doc, f));
  return values.includes(undefined) ? null : gidxKeyOf(values);
}

/** The `fmt` byte of the route key (catalog.md §3): frozen for this encoding of keys. */
const ROUTE_FORMAT = 1;
const idBytes = (index: string): Uint8Array => Uint8Array.from({ length: index.length / 2 }, (_, i) => parseInt(index.slice(2 * i, 2 * i + 2), 16));

/** The bucket (0..n-1) of a key: MurmurHash3 over `fmt ‖ indexId ‖ 0x00 ‖ key`. Never change it. */
export function gidxBucketOf(index: string, key: Uint8Array, n: number): number {
  const id = idBytes(index);
  const bytes = new Uint8Array(id.length + 2 + key.length);
  bytes[0] = ROUTE_FORMAT;
  bytes.set(id, 1);
  bytes.set(key, id.length + 2);
  return murmur3x86_32(bytes) % n;
}

/**
 * The digest that stands for a key in the buckets: the first 16 bytes of HMAC-SHA256(secret, indexId ‖ key). `check` is
 * a value of the secret alone, which tells a lookup whether the entries were made with the same one.
 */
export async function gidxDigests(secret: string): Promise<{ of(index: string, key: Uint8Array): Promise<Uint8Array>; check: string }> {
  const hmac = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sign = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.sign("HMAC", hmac, Uint8Array.from(bytes))).slice(0, 16);
  const check = [...(await sign(new TextEncoder().encode("gidx-check")))].map((x) => x.toString(16).padStart(2, "0")).join("");
  return {
    check,
    of: (index, key) => {
      const id = idBytes(index);
      const bytes = new Uint8Array(id.length + key.length);
      bytes.set(id);
      bytes.set(key, id.length);
      return sign(bytes);
    },
  };
}

const randomNonce = (): string => [...crypto.getRandomValues(new Uint8Array(12))].map((x) => x.toString(16).padStart(2, "0")).join("");
/** The bytes of a row as it was read, near enough. */
const rowBytes = (r: SqlRow): number => Object.values(r).reduce<number>((n, x) => n + (typeof x === "string" || x instanceof Uint8Array ? x.length : 8), 0);
/** No lane: `work`'s default. */
const NONE: ReadonlySet<string> = new Set();
/** The name of a lane, an index in a bucket. */
export const gidxLane = (index: string, b: number): string => `${index}/${b}`;
const flag = (x: boolean): number => (x ? 1 : 0);

// ------------------------------------------------------------------------------------------------ the source shard

export const GIDX_SOURCE_DDL: readonly string[] = [
  // Pairs to look at: written with the change, deleted once delivered. `ver`: the version of the pair's last change.
  `CREATE TABLE IF NOT EXISTS _ember_gidx_out (b INTEGER NOT NULL, index_id TEXT NOT NULL, key BLOB NOT NULL, id TEXT NOT NULL, ver INTEGER NOT NULL, at REAL NOT NULL,
    PRIMARY KEY (b, index_id, key, id)) WITHOUT ROWID`,
  // `ep` 0: the lane has to be opened (again), and `nonce` is the one the bucket is thought to hold ('' for none).
  // `more`: what the bucket was last told. `owed`: the bucket lost what this lane had sent, so the lane needs a resend.
  // `hung`: after a failure (`next_at` above 0), whether the bucket gave no answer, or one that refused the call.
  `CREATE TABLE IF NOT EXISTS _ember_gidx_lanes (index_id TEXT NOT NULL, b INTEGER NOT NULL, ep INTEGER NOT NULL, nonce TEXT NOT NULL, more INTEGER NOT NULL DEFAULT 0,
    owed INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, next_at REAL NOT NULL DEFAULT 0, hung INTEGER NOT NULL DEFAULT 0, last_error TEXT,
    PRIMARY KEY (index_id, b)) WITHOUT ROWID`,
  // What `work` and the resend look for. A lane at rest is in none of them, and there may be 4096 lanes per index.
  "CREATE INDEX IF NOT EXISTS _ember_gidx_lanes_closed ON _ember_gidx_lanes (index_id, next_at) WHERE ep = 0",
  "CREATE INDEX IF NOT EXISTS _ember_gidx_lanes_more ON _ember_gidx_lanes (index_id, next_at) WHERE more = 1",
  "CREATE INDEX IF NOT EXISTS _ember_gidx_lanes_owed ON _ember_gidx_lanes (index_id, b) WHERE owed = 1",
  "CREATE INDEX IF NOT EXISTS _ember_gidx_lanes_failing ON _ember_gidx_lanes (index_id, hung, next_at) WHERE next_at > 0",
  // `epoch`: the engine's, to which the lanes belong. `build`: the one the last finished resend covered; 0 = one is owed.
  // `since`: the env's build when the lanes were last forgotten, so that every lane is newer.
  `CREATE TABLE IF NOT EXISTS _ember_gidx_state (index_id TEXT PRIMARY KEY, epoch TEXT NOT NULL, build INTEGER NOT NULL, since INTEGER NOT NULL) WITHOUT ROWID`,
  // The one resend in progress (`b` null: of every bucket; `cursor`: the last row done), or, with no index, the
  // buckets in which a broken history still has to open every index (`open`, a bit each).
  `CREATE TABLE IF NOT EXISTS _ember_gidx_job (one INTEGER PRIMARY KEY CHECK (one = 1), index_id TEXT, b INTEGER, build INTEGER NOT NULL, cursor INTEGER, open BLOB)`,
];

type Lane = { ep: number; nonce: string; more: boolean; owed: boolean; attempts: number; nextAt: number };
type IndexState = { epoch: string; build: number; since: number };
type Job = { index: string | null; b: number | null; build: number; cursor: number | null; open: Uint8Array | null };
type Bound = GidxIndex & { layout: Layout; select: string };

/**
 * A lane with something to send, not before `nextAt`: 0, unless its last call failed. `hung`: that one got no answer, else it was refused.
 * `cut`: it got none in a short time only (the caller's own list, by `gidxLane`), so the bucket may be slow and well.
 */
export type GidxWork = { index: string; b: number; nextAt: number; hung?: true; cut?: true };

export type GidxSourceOptions = {
  manifest: SchemaManifest;
  /** The layout's N. */
  buckets: number;
  /**
   * The build of an index in the env (`EMBER_GIDX`). 0: the buckets have not been told of it, so its pairs wait and nothing
   * is sent. Without the function every index has build 1.
   */
  buildOf?: (index: string) => number;
  nonce?: () => string;
};

/**
 * The source shard's side of its global indexes. What it holds in memory (openings under way, calls in flight, the page
 * of the resend) can be lost at each moment: every method finds the rest in the tables.
 */
export class GidxSource {
  readonly indexes: readonly GidxIndex[];
  private readonly byId = new Map<string, Bound>();
  private readonly byTable = new Map<string, Bound[]>();
  private readonly storages = new Map<string, TableStorage>();
  private exists: boolean | undefined;
  /** The nonce of an opening under way, and what it replaces: a retry says the same, until the bucket names another. */
  private opening = new Map<string, { nonce: string; was: string | null }>();
  /**
   * One call per lane, and how many of its pairs (the first ones) are the resend's page. An answer to another call is
   * ignored: its lane has begun again since.
   */
  private inFlight = new Map<string, { call: GidxCall; page: number }>();
  /** The resend's page: the pairs not yet acknowledged, by lane, and the row it ends at (`last`: the table's end). */
  private page: { lanes: Map<string, GidxPair[]>; end: number | null; last: boolean } | null = null;

  constructor(
    private readonly driver: SqlDriver,
    private readonly o: GidxSourceOptions,
  ) {
    this.indexes = globalIndexesOf(o.manifest);
    for (const i of this.indexes) {
      const p = projectLayout(tableLayout(i.table, o.manifest.tables[i.table]!), i.fields);
      const bound = { ...i, layout: p.layout, select: p.select };
      this.byId.set(i.id, bound);
      this.byTable.set(i.table, [...(this.byTable.get(i.table) ?? []), bound]);
    }
  }

  private readonly exec = (sql: string, ...p: SqlValue[]): SqlRow[] => this.driver.exec(sql, ...p).rows;

  private hasTables(): boolean {
    this.exists ??= this.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_ember_gidx_job'").length > 0;
    return this.exists;
  }

  private ensure(): void {
    if (this.hasTables()) return;
    for (const s of GIDX_SOURCE_DDL) this.exec(s);
    this.exists = true;
  }

  /** Whether the state is of this schema's indexes: if not, `migrated` has not run for it here. Read at every boot. */
  get current(): boolean {
    const states = this.states();
    return states.size === this.byId.size && [...this.byId.keys()].every((i) => states.has(i));
  }

  /** The tables were rewritten (another storage format), and a row's number may be another one: a resend in progress starts over. */
  rewind(): void {
    if (this.job()?.index) this.exec("UPDATE _ember_gidx_job SET cursor = NULL");
    this.reset();
  }

  /** A transaction or savepoint of the caller rolled back: it may have made the tables. */
  rolledBack(): void {
    this.exists = undefined;
  }

  /** Forgets what is in memory: after a migration, a restore or an aborted transaction. */
  reset(): void {
    this.exists = undefined;
    this.storages.clear();
    this.opening.clear();
    this.inFlight.clear();
    this.page = null;
  }

  private target(index: string): number {
    return this.byId.has(index) ? (this.o.buildOf?.(index) ?? 1) : 0;
  }

  private states(): Map<string, IndexState> {
    if (!this.hasTables()) return new Map();
    return new Map(this.exec("SELECT * FROM _ember_gidx_state").map((r) => [r.index_id as string, { epoch: r.epoch as string, build: Number(r.build), since: Number(r.since) }]));
  }

  // ---- history (§3.6, §3.7)

  /**
   * In the migration to this schema: `added` are the indexes that the version before it did not have. Each starts anew,
   * whatever this shard had of it before; what the schema no longer has is dropped.
   */
  migrated(added: readonly string[], epoch: string): void {
    if (!this.byId.size && !this.hasTables()) return;
    this.ensure();
    const known = new Set([...this.states().keys(), ...this.exec("SELECT DISTINCT index_id AS i FROM _ember_gidx_lanes").map((r) => r.i as string)]);
    for (const index of new Set([...known, ...this.byId.keys()])) {
      const mine = this.byId.get(index);
      if (mine && known.has(index) && !added.includes(index)) continue;
      for (const t of ["out", "lanes", "state"]) this.exec(`DELETE FROM _ember_gidx_${t} WHERE index_id = ?`, index);
      this.exec("DELETE FROM _ember_gidx_job WHERE index_id = ?", index);
      if (!mine) continue;
      const empty = this.exec(`SELECT 1 AS x FROM ${q(mine.table)} LIMIT 1`).length === 0;
      this.exec("INSERT INTO _ember_gidx_state (index_id, epoch, build, since) VALUES (?, ?, ?, ?)", index, epoch, empty ? this.target(index) : 0, this.target(index));
    }
    this.reset();
  }

  /** At every boot, and in the transaction that changes the engine's epoch. Whether the history was broken. */
  checkEpoch(epoch: string): boolean {
    if (![...this.states().values()].some((s) => s.epoch !== epoch)) return false;
    this.broken(epoch);
    return true;
  }

  /**
   * The one rule for a broken history (§3.6): nothing sent before counts. Every lane and the resend in progress are forgotten, every
   * index owes a resend, and every index is opened anew in all the buckets, also where the shard remembers nothing: it
   * may have forgotten one that knows it, and a bucket that holds no nonce of it would accept a first opening from
   * before. A restore calls it itself, because the shard may go back to before it had an index, and then no state is left
   * to compare.
   */
  broken(epoch: string): void {
    this.ensure();
    this.exec("DELETE FROM _ember_gidx_lanes");
    for (const index of this.states().keys()) this.exec("UPDATE _ember_gidx_state SET epoch = ?, build = 0, since = ? WHERE index_id = ?", epoch, this.target(index), index);
    const open = new Uint8Array(Math.ceil(this.o.buckets / 8));
    for (let b = 0; b < this.o.buckets; b++) open[b >> 3]! |= 1 << (b & 7);
    this.exec("INSERT OR REPLACE INTO _ember_gidx_job (one, index_id, b, build, cursor, open) VALUES (1, NULL, NULL, 0, NULL, ?)", open);
    this.reset();
  }

  /** An import's step gives the engine a new epoch but no new history: it writes its pairs as a commit does. */
  carry(from: string, to: string): void {
    if (this.hasTables()) this.exec("UPDATE _ember_gidx_state SET epoch = ? WHERE epoch = ?", to, from);
  }

  // ---- the mutation (§3.3 step 1)

  /** In the transaction of the commit that becomes version `ver`: the pairs its changes touch. Whether there was one. */
  enqueue(changes: readonly RowChange[], ver: number, at: number): boolean {
    let wrote = false;
    for (const c of changes) {
      for (const i of this.byTable.get(c.table) ?? []) {
        const before = gidxKey(i.fields, c.before);
        const after = gidxKey(i.fields, c.after);
        if (before && after && compareBytes(before, after) === 0) continue;
        for (const key of [before, after]) {
          if (!key) continue;
          this.ensure();
          this.exec(
            "INSERT INTO _ember_gidx_out (b, index_id, key, id, ver, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (b, index_id, key, id) DO UPDATE SET ver = excluded.ver",
            gidxBucketOf(i.id, key, this.o.buckets), i.id, key, c.id, ver, at,
          );
          wrote = true;
        }
      }
    }
    return wrote;
  }

  // ---- lanes (§3.3 steps 2 to 5)

  private lane(index: string, b: number): Lane | undefined {
    const r = this.exec("SELECT * FROM _ember_gidx_lanes WHERE index_id = ? AND b = ?", index, b)[0];
    return r && { ep: Number(r.ep), nonce: r.nonce as string, more: r.more === 1, owed: r.owed === 1, attempts: Number(r.attempts), nextAt: Number(r.next_at) };
  }

  private job(): Job | undefined {
    if (!this.hasTables()) return undefined;
    const r = this.exec("SELECT * FROM _ember_gidx_job")[0];
    const num = (x: SqlValue | undefined) => (x === null || x === undefined ? null : Number(x));
    return r && { index: r.index_id as string | null, b: num(r.b), build: Number(r.build), cursor: num(r.cursor), open: r.open instanceof Uint8Array ? r.open : null };
  }

  /** Whether a resend of the lane is owed or running: the bucket must hear `more` until it ends. */
  private resending(index: string, b: number, owed: boolean, job: Job | undefined): boolean {
    if (owed || (job?.index === index && (job.b === null || job.b === b))) return true;
    return (this.states().get(index)?.build ?? 0) < this.target(index);
  }

  /**
   * The lanes with something to send and no call in flight, in four groups. First up to `limit` of those that a bucket
   * refused, the soonest first: it says `complete: false` only until their next call is due (§3.5). Then up to `limit + hung` of `cut`, the
   * soonest first, since they may take a slot of either kind. Then up to `limit` that did not
   * fail, and of them first the ones to be opened: no resend's page matters before a bucket knows of it. Then up to `hung` of the others
   * that got no answer, the soonest first: counted apart, so that they hide no lane of a bucket that answers (§3.3).
   */
  work(limit = Infinity, hung = limit, cut: ReadonlySet<string> = NONE): GidxWork[] {
    if (!this.hasTables()) return [];
    const job = this.job();
    const states = this.states();
    const free = (index: string, b: number) => this.target(index) > 0 && !this.inFlight.has(gidxLane(index, b));
    const lanes = new Map<string, GidxWork>();
    const add = (index: string, b: number) => void (free(index, b) && lanes.set(gidxLane(index, b), { index, b, nextAt: 0 }));
    const well = (index: string, b: number) => void (!lanes.has(gidxLane(index, b)) && !this.lane(index, b)?.nextAt && add(index, b));
    // One more for each that a call in flight, or the resend in progress, takes out.
    const most = (n: number) => (n === Infinity ? -1 : n + this.inFlight.size + 1);
    const some = (where: string, index: string) => this.exec(`SELECT b FROM _ember_gidx_lanes WHERE index_id = ? AND ${where} AND next_at = 0 LIMIT ?`, index, most(limit));
    // The bucket was told `more`, and it is over once no resend of the lane is owed or runs: it has to hear so.
    const told = (index: string) => (states.get(index)?.build ?? 0) >= this.target(index) && !(job?.index === index && job.b === null);
    const jobOf = (index: string) => (job?.index === index ? job.b : null);
    for (const { id } of this.indexes) if (lanes.size < limit) for (const r of some("ep = 0", id)) add(id, Number(r.b));
    const paged = [...(this.page?.lanes.keys() ?? [])].map((k): [string, number] => [k.split("/")[0]!, Number(k.split("/")[1])]);
    for (const [index, b] of paged) if (lanes.size < limit) well(index, b);
    // One step per lane of the outbox, not one per row.
    for (let at: [number, string] = [-1, ""]; lanes.size < limit; ) {
      const r = this.exec("SELECT b, index_id FROM _ember_gidx_out WHERE (b, index_id) > (?, ?) ORDER BY b, index_id LIMIT 1", ...at)[0];
      if (!r) break;
      at = [Number(r.b), r.index_id as string];
      well(at[1], at[0]);
    }
    for (const { id } of this.indexes) if (lanes.size < limit && told(id)) for (const r of some("more = 1 AND owed = 0", id)) if (jobOf(id) !== Number(r.b)) add(id, Number(r.b));
    const cuts = [...cut].map((k) => ({ index: k.slice(0, k.lastIndexOf("/")), b: Number(k.slice(k.lastIndexOf("/") + 1)) }));
    const failed = (hung: boolean, limit: number, isCut = false): GidxWork[] => (limit ? this.indexes : []).flatMap(({ id }) => {
      const rows = this.exec(
        `SELECT b, next_at FROM _ember_gidx_lanes l WHERE index_id = ?1 AND next_at > 0 AND hung = ?6 AND (ep = 0 OR b IN (SELECT value FROM json_each(?2))
          OR EXISTS (SELECT 1 FROM _ember_gidx_out o WHERE o.b = l.b AND o.index_id = ?1) OR (?3 AND more = 1 AND owed = 0 AND b IS NOT ?4)) AND (b IN (SELECT value FROM json_each(?7))) = ?8 ORDER BY next_at LIMIT ?5`,
        id, JSON.stringify(paged.filter(([i]) => i === id).map(([, b]) => b)), flag(told(id)), jobOf(id), most(limit), flag(hung),
        JSON.stringify(hung ? cuts.filter((c) => c.index === id).map((c) => c.b) : []), flag(isCut),
      );
      return rows.filter((r) => free(id, Number(r.b))).map((r): GidxWork => ({ index: id, b: Number(r.b), nextAt: Number(r.next_at), ...(hung ? { hung } : {}), ...(isCut ? { cut: true } : {}) }));
    }).sort((x, y) => x.nextAt - y.nextAt).slice(0, limit);
    return [...failed(false, limit), ...(cut.size ? failed(true, limit + hung, true) : []), ...lanes.values(), ...failed(true, hung)];
  }

  /**
   * The lane's next call, read from the state at version `v`, or null when it has nothing to say or has a call in flight.
   * Ends with `answer` or `failed`.
   */
  call(index: string, b: number, v: number): GidxCall | null {
    const k = gidxLane(index, b);
    if (!this.hasTables() || this.inFlight.has(k)) return null;
    const mine = this.byId.get(index);
    if (!mine || !this.target(index)) return null;
    const lane = this.lane(index, b);
    const page = this.page?.lanes.get(k) ?? [];
    // The lengths first: SQLite answers them without reading the keys.
    const room = GIDX_BATCH - page.length;
    const lengths = this.exec("SELECT LENGTH(key) AS n FROM _ember_gidx_out WHERE b = ? AND index_id = ? ORDER BY key, id LIMIT ?", b, index, room + 1).map((r) => Number(r.n));
    let take = 0;
    for (let bytes = page.reduce((n, p) => n + p.key.length, 0); take < Math.min(room, lengths.length); take++) {
      bytes += lengths[take]!;
      if (bytes > GIDX_BYTES && take + page.length > 0) break;
    }
    const rest = lengths.length > take;
    const waiting = take ? this.exec("SELECT key, id FROM _ember_gidx_out WHERE b = ? AND index_id = ? ORDER BY key, id LIMIT ?", b, index, take) : [];
    let more = rest || this.resending(index, b, lane?.owed ?? false, this.job());
    if (!page.length && !waiting.length && lane?.ep !== 0 && (!lane?.more || more)) return null;
    const all = [...page, ...waiting.map((r) => ({ key: r.key as Uint8Array, id: r.id as string }))];
    const pairs = this.look(mine, all);
    more ||= pairs.length < all.length;
    const common = { index, b, build: this.target(index), v, more, pairs };
    let call: GidxCall;
    if (lane && lane.ep > 0) call = { ...common, kind: "batch", ep: lane.ep, nonce: lane.nonce };
    else {
      let o = this.opening.get(k);
      if (!o) this.opening.set(k, (o = { nonce: (this.o.nonce ?? randomNonce)(), was: lane?.nonce || null }));
      call = { ...common, kind: "open", ...o };
    }
    this.inFlight.set(k, { call, page: Math.min(page.length, pairs.length) });
    return call;
  }

  /**
   * Whether each pair's row has the key now. From the document: an index still being built has no key columns yet. Only
   * the first pairs, when their rows are long: a short key may be of a row that has a long one now.
   */
  private look(i: Bound, pairs: readonly GidxPair[]): GidxCall["pairs"] {
    let storage = this.storages.get(i.table);
    if (!storage) this.storages.set(i.table, (storage = readStorage(this.exec, i.table)));
    const out: GidxCall["pairs"] = [];
    for (let bytes = 0; out.length < pairs.length && bytes < GIDX_BYTES; ) {
      const part = pairs.slice(out.length, out.length + GIDX_ROWS);
      const rows = selectByIds(this.exec, i.table, storage, part.map((p) => p.id), i.select);
      const keys = new Map([...rows].map(([id, r]) => [id, gidxKey(i.fields, decodeRow(i.layout, r))]));
      for (const r of rows.values()) bytes += rowBytes(r);
      for (const p of part) {
        const now = keys.get(p.id);
        out.push({ ...p, present: !!now && compareBytes(now, p.key) === 0 });
      }
    }
    return out;
  }

  /** Whether `answer` will be one statement at most, which needs no transaction around it: the usual batch. */
  answersInOne(call: GidxCall, reply: GidxReply): boolean {
    const lane = this.lane(call.index, call.b);
    return reply.ok && call.kind === "batch" && !!lane && lane.more === call.more && !lane.attempts && !this.inFlight.get(gidxLane(call.index, call.b))?.page;
  }

  /** The bucket's answer to `call`. `epoch`: the engine's, for a bucket that says this shard went back. */
  answer(call: GidxCall, reply: Exclude<GidxReply, { why: "old" } | { why: "secret" }>, epoch: string): void {
    const { index, b } = call;
    const k = gidxLane(index, b);
    const mine = this.inFlight.get(k);
    if (mine?.call !== call) return;
    this.inFlight.delete(k);
    if (!reply.ok) {
      if (reply.why === "held") {
        this.opening.set(k, { nonce: this.opening.get(k)!.nonce, was: reply.nonce });
        // Stored too: a shard that restarts after every call must still get past this answer.
        this.exec("INSERT INTO _ember_gidx_lanes (index_id, b, ep, nonce) VALUES (?, ?, 0, ?) ON CONFLICT (index_id, b) DO UPDATE SET nonce = excluded.nonce", index, b, reply.nonce ?? "");
      }
      else if (reply.why === "behind") this.broken(epoch);
      else this.exec("UPDATE _ember_gidx_lanes SET ep = 0, nonce = '', owed = 1 WHERE index_id = ? AND b = ?", index, b);
      return;
    }
    const out = call.pairs.slice(mine.page);
    // The batch's rows are a range of the lane's: a row of it that changed since has a later version and stays.
    if (out.length) {
      const [first, last] = [out[0]!, out[out.length - 1]!];
      this.exec("DELETE FROM _ember_gidx_out WHERE b = ? AND index_id = ? AND (key, id) >= (?, ?) AND (key, id) <= (?, ?) AND ver <= ?", b, index, first.key, first.id, last.key, last.id, call.v);
    }
    const lane = this.lane(index, b);
    if (call.kind === "open") {
      this.opening.delete(k);
      this.exec(
        `INSERT INTO _ember_gidx_lanes (index_id, b, ep, nonce, more) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (index_id, b) DO UPDATE SET ep = excluded.ep, nonce = excluded.nonce, more = excluded.more, attempts = 0, next_at = 0, last_error = NULL`,
        index, b, reply.ep, call.nonce, flag(call.more),
      );
    } else if (lane && (lane.more !== call.more || lane.attempts)) {
      this.exec("UPDATE _ember_gidx_lanes SET more = ?, attempts = 0, next_at = 0, last_error = NULL WHERE index_id = ? AND b = ?", flag(call.more), index, b);
    }
    if (mine.page) {
      const left = this.page!.lanes.get(k)!.slice(mine.page);
      if (left.length) this.page!.lanes.set(k, left);
      else this.page!.lanes.delete(k);
      this.endPage();
    }
  }

  /**
   * `call` got no answer, or one that refused it (`refused`): the lane, alone, waits until `nextAt` (of its failures in a
   * row). One statement. `error` must not hold a key (§3.9).
   */
  failed(call: GidxCall, error: string, nextAt: (attempts: number) => number, refused = false): void {
    const k = gidxLane(call.index, call.b);
    if (this.inFlight.get(k)?.call !== call) return;
    this.inFlight.delete(k);
    const at = nextAt((this.lane(call.index, call.b)?.attempts ?? 0) + 1);
    this.exec(
      `INSERT INTO _ember_gidx_lanes (index_id, b, ep, nonce, attempts, next_at, hung, last_error) VALUES (?, ?, 0, '', 1, ?, ?, ?)
       ON CONFLICT (index_id, b) DO UPDATE SET attempts = attempts + 1, next_at = excluded.next_at, hung = excluded.hung, last_error = excluded.last_error`,
      call.index, call.b, at, flag(!refused), error,
    );
  }

  /**
   * The bucket refused a call of this lane, and said so after the lane had been told that it `failed` without an answer: it is no lane that hangs, and
   * waits until `from` at least. Whether that was so: not when another call of the lane is under way.
   */
  refusedLate(index: string, b: number, error: string, from: number): boolean {
    if (this.inFlight.has(gidxLane(index, b))) return false;
    return this.exec("UPDATE _ember_gidx_lanes SET hung = 0, next_at = max(next_at, ?), last_error = ? WHERE index_id = ? AND b = ? AND next_at > 0 AND hung = 1 RETURNING 1 AS x", from, error, index, b).length > 0;
  }

  // ---- the resend (§3.6)

  /** After a broken history: the buckets in which every index is still to be opened (`reopen`), before a resend starts. */
  toReopen(): number[] {
    const open = this.job()?.open;
    return open ? Array.from({ length: this.o.buckets }, (_, b) => b).filter((b) => open[b >> 3]! & (1 << (b & 7))) : [];
  }

  /**
   * Bucket `b`: a lane to be opened for every index (`work` has them now). By bucket, not all in the transaction that
   * found the history broken: there may be 4096 of them. The openings say `was: null`; where that is wrong, the bucket
   * names the nonce it holds.
   */
  reopen(b: number): void {
    const open = this.job()?.open;
    if (!open || !(open[b >> 3]! & (1 << (b & 7)))) return;
    for (const { id } of this.indexes) this.exec("INSERT INTO _ember_gidx_lanes (index_id, b, ep, nonce) VALUES (?, ?, 0, '') ON CONFLICT DO NOTHING", id, b);
    const left = Uint8Array.from(open);
    left[b >> 3]! &= ~(1 << (b & 7));
    if (left.some((x) => x)) this.exec("UPDATE _ember_gidx_job SET open = ?", left);
    else this.exec("DELETE FROM _ember_gidx_job");
  }

  /**
   * One step of the resend that is owed: starts it, or reads its next page into the lanes. False: nothing to do until a
   * lane is answered, or at all. The page's rows go out in the same lanes and by the same calls as every other pair.
   */
  resend(): boolean {
    if (!this.hasTables() || this.page) return false;
    let job = this.job();
    if (job?.open) return false;
    if (job && !this.target(job.index!)) {
      // This version does not send the index: its resend starts again with the build that comes. One bucket's is owed again,
      // since the same build may come back, and then nothing else would ask for it.
      if (job.b !== null) this.exec("UPDATE _ember_gidx_lanes SET owed = 1 WHERE index_id = ? AND b = ?", job.index, job.b);
      this.exec("DELETE FROM _ember_gidx_job");
      job = undefined;
    }
    if (!job) {
      job = this.nextJob();
      if (!job) return false;
    }
    const i = this.byId.get(job.index!)!;
    const lanes = new Map<string, GidxPair[]>();
    let end = job.cursor;
    let last = false;
    let bytes = 0;
    for (let rows = 0; !last && rows < GIDX_BATCH && bytes < GIDX_BYTES; rows += GIDX_ROWS) {
      const some = this.exec(`SELECT "_rowid" AS "__rowid", ${i.select} FROM ${q(i.table)} ${end === null ? "" : `WHERE "_rowid" > ${end}`} ORDER BY "_rowid" LIMIT ${GIDX_ROWS}`);
      last = some.length < GIDX_ROWS;
      for (const r of some) {
        if (bytes >= GIDX_BYTES) {
          last = false;
          break;
        }
        end = Number(r.__rowid);
        const key = gidxKey(i.fields, decodeRow(i.layout, r));
        // A row of another bucket counts, too: it was read, and its key hashed.
        bytes += rowBytes(r);
        const b = key && gidxBucketOf(i.id, key, this.o.buckets);
        if (b === null || (job.b !== null && job.b !== b)) continue;
        const k = gidxLane(i.id, b);
        const pairs = lanes.get(k);
        if (pairs) pairs.push({ key: key!, id: r._id as string });
        else lanes.set(k, [{ key: key!, id: r._id as string }]);
      }
    }
    // A call in flight was read before this page: the lane's next one takes it.
    this.page = { lanes, end, last };
    this.endPage();
    return true;
  }

  /** Starts what is owed first: an index's resend, then a lane's. A job is never widened: what is owed since is the next. */
  private nextJob(): Job | undefined {
    const states = this.states();
    const index = this.indexes.find((i) => (states.get(i.id)?.build ?? 0) < this.target(i.id))?.id;
    if (index !== undefined) {
      const build = this.target(index);
      this.exec("INSERT INTO _ember_gidx_job (one, index_id, b, build) VALUES (1, ?, NULL, ?)", index, build);
      this.exec("UPDATE _ember_gidx_lanes SET owed = 0 WHERE index_id = ? AND owed = 1", index);
      // A new epoch in each bucket, so that what this resend does not say again becomes void. Not when every lane is
      // newer than what the resend is for (a broken history): each has told its bucket `more` since it was opened, for
      // this build, and nothing else.
      const state = states.get(index);
      if (state?.build !== 0 || state.since !== build) {
        this.exec("UPDATE _ember_gidx_lanes SET ep = 0 WHERE index_id = ? AND ep > 0", index);
        for (const [k, { call }] of this.inFlight) if (call.index === index && call.kind === "batch") this.inFlight.delete(k);
      }
      return this.job();
    }
    const lane = this.owedLane();
    if (!lane) return undefined;
    this.exec("INSERT INTO _ember_gidx_job (one, index_id, b, build) VALUES (1, ?, ?, 0)", lane.index_id as string, Number(lane.b));
    this.exec("UPDATE _ember_gidx_lanes SET owed = 0 WHERE index_id = ? AND b = ?", lane.index_id as string, Number(lane.b));
    return this.job();
  }

  /** A lane that is owed a resend, of an index that is not held back: that one's waits for a version that sends it. */
  private owedLane(): SqlRow | undefined {
    for (const { id } of this.indexes) {
      const r = this.target(id) ? this.exec("SELECT index_id, b FROM _ember_gidx_lanes WHERE index_id = ? AND owed = 1 ORDER BY b LIMIT 1", id)[0] : undefined;
      if (r) return r;
    }
    return undefined;
  }

  /** Whether `reopen` or `resend` has something to do now, not only once a lane is answered. */
  owesStep(): boolean {
    if (!this.hasTables() || this.page) return false;
    const states = this.states();
    return !!this.job() || this.indexes.some((i) => (states.get(i.id)?.build ?? 0) < this.target(i.id)) || !!this.owedLane();
  }

  /** Whether a bucket is still to hear that this shard's history broke, or that a resend began (§3.6). */
  unopened(): boolean {
    return !!this.job()?.open || this.indexes.some(({ id }) => this.target(id) > 0 && this.closed(id));
  }

  private closed(index: string): boolean {
    return this.hasTables() && this.exec("SELECT 1 AS x FROM _ember_gidx_lanes WHERE index_id = ? AND ep = 0 LIMIT 1", index).length > 0;
  }

  /** For `inspect()`: the pairs that wait and since when, and the lanes whose last call failed. */
  lag(index: string): { waiting: number; since: number | null; failing: number; lastError: string | null } {
    if (!this.hasTables()) return { waiting: 0, since: null, failing: 0, lastError: null };
    const out = this.exec("SELECT COUNT(*) AS n, MIN(at) AS at FROM _ember_gidx_out WHERE index_id = ?", index)[0]!;
    const bad = this.exec("SELECT COUNT(*) AS n, MAX(last_error) AS e FROM _ember_gidx_lanes WHERE index_id = ? AND attempts > 0", index)[0]!;
    return { waiting: Number(out.n), since: out.at === null ? null : Number(out.at), failing: Number(bad.n), lastError: bad.e as string | null };
  }

  /** Once every lane has the page: the cursor moves, or the resend ends (its lanes then say `more: false`, `work`). */
  private endPage(): void {
    const page = this.page;
    if (!page || page.lanes.size) return;
    this.page = null;
    if (!page.last) {
      this.exec("UPDATE _ember_gidx_job SET cursor = ?", page.end);
      return;
    }
    const job = this.job()!;
    if (job.b === null) this.exec("UPDATE _ember_gidx_state SET build = ? WHERE index_id = ?", job.build, job.index);
    this.exec("DELETE FROM _ember_gidx_job");
  }

  /**
   * Per index: the build this shard is done with (0: something is owed). The walk of a build asks this. `ready` makes
   * every source void that was not heard since the build began, so a lane still to be opened is not done either, nor is a
   * bucket.
   */
  builds(): Map<string, number> {
    const states = this.states();
    const reopening = !!this.job()?.open;
    return new Map(this.indexes.map((i) => [i.id, reopening || this.closed(i.id) ? 0 : (states.get(i.id)?.build ?? 0)]));
  }
}

// ------------------------------------------------------------------------------------------------ the index bucket

/** How the nonce of a forgotten source begins. A shard's begins with a hex digit, and `-` sorts before all of them. */
const FORGOTTEN = "-";
const IS_FORGOTTEN = "nonce < '0'";
/**
 * How long a pass over a bucket's entries waits, when nobody asked for it: one that a delivery made necessary, or that
 * follows another one. After a deploy every shard opens its lanes anew, each at its time, and each makes entries void. So
 * they share a pass per wait, and do not start one each (§3.8). What is void counts nowhere meanwhile.
 */
export const GIDX_SWEEP_MS = 5 * 60_000;

export const GIDX_BUCKET_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS _ember_gidx (ix INTEGER NOT NULL, dk BLOB NOT NULL, src INTEGER NOT NULL, id TEXT NOT NULL, ep INTEGER NOT NULL, PRIMARY KEY (ix, dk, src, id)) WITHOUT ROWID`,
  // A source is a lane as the bucket sees it. AUTOINCREMENT: a number never names a second tenant, not even in an entry
  // that is still to be swept. `ver`: the mark. `floor`: entries of earlier epochs are void. `nonce` "-…": forgotten, and
  // `ver` is then the first pass that sees all of its entries.
  `CREATE TABLE IF NOT EXISTS _ember_gidx_sources (src INTEGER PRIMARY KEY AUTOINCREMENT, shard TEXT NOT NULL, ix INTEGER NOT NULL, ep INTEGER NOT NULL, nonce TEXT NOT NULL,
    ver INTEGER NOT NULL, more INTEGER NOT NULL, floor INTEGER NOT NULL, build INTEGER NOT NULL, UNIQUE (ix, shard))`,
  "CREATE INDEX IF NOT EXISTS _ember_gidx_sources_more ON _ember_gidx_sources (ix, build) WHERE more = 1",
  `CREATE INDEX IF NOT EXISTS _ember_gidx_sources_gone ON _ember_gidx_sources (ver) WHERE ${IS_FORGOTTEN}`,
  // `index_id` null: removed, and `drop` deletes what this row had. `build`: the highest heard of. `ready`: the last one
  // of which every shard is known to be done. `secret`: the check value of the secret that the entries of `build` are made
  // with. `shed`: a delivery was refused, and the index is not complete before then. `inc`: changes when the bucket loses its data or `ready` is taken back, so
  // that a late `ready` finds another one. `since`: a call for an earlier build is from before the index was removed.
  "CREATE TABLE IF NOT EXISTS _ember_gidx_indexes (ix INTEGER PRIMARY KEY AUTOINCREMENT, index_id TEXT UNIQUE, inc TEXT NOT NULL, build INTEGER NOT NULL, ready INTEGER NOT NULL, secret TEXT, since INTEGER NOT NULL, shed REAL NOT NULL DEFAULT 0)",
  // The pass over the entries that is owed, if any. `at`: when it begins. `cursor`: where it is (null: it has not begun).
  // `again`: another one follows, after the wait (1) or at once (2), since entries became void behind it.
  "CREATE TABLE IF NOT EXISTS _ember_gidx_sweep (one INTEGER PRIMARY KEY CHECK (one = 1), pass INTEGER NOT NULL, at INTEGER NOT NULL, cursor TEXT, again INTEGER NOT NULL DEFAULT 0)",
];

type Source = { src: number; ep: number; nonce: string; ver: number; more: boolean; floor: number };
type IndexRow = { ix: number; inc: string; build: number; ready: number; secret: string | null; since: number; shed: number };

/** The part of a key's digest that its cursors carry. */
const cursorKey = (dk: Uint8Array): string => [...dk.subarray(0, 6)].map((x) => x.toString(16).padStart(2, "0")).join("");

/**
 * A lookup's cursor: the last source of its page, the bucket's `inc` at the time, and a part of the key's digest. A bucket that lost
 * its data gives its sources other numbers, and with another key the sources up to that one were never looked at: either way a
 * page could pass over a claimant. Null: not a cursor of a lookup of `dk`.
 */
export function gidxCursor(cursor: string, dk: Uint8Array): { inc: string; src: number } | null {
  const m = /^(\w{1,64}):(\d{1,15}):([0-9a-f]{12})$/.exec(cursor);
  return m && m[3] === cursorKey(dk) ? { inc: m[1]!, src: Number(m[2]) } : null;
}

/** What a lookup asks a bucket. `build` and `check`: what the asking version and its secret expect. */
export type GidxLookup = { index: string; dk: Uint8Array; build: number; check: string; cursor?: string | null };

/**
 * An index bucket's side. The caller creates the tables (`GIDX_BUCKET_DDL`) when the object takes its role, and calls
 * `work` at the time that `nextAt` says. `owed` runs in the transaction that makes work or brings it forward.
 */
export class GidxBucket {
  constructor(
    private readonly driver: SqlDriver,
    private readonly nonce: () => string = randomNonce,
    private readonly owed: () => void = () => {},
    private readonly now: () => number = Date.now,
  ) {}

  private readonly exec = (sql: string, ...p: SqlValue[]): SqlRow[] => this.driver.exec(sql, ...p).rows;

  /** The row of an index, or of a projection (projection-state.ts), whose builds go by the same rules. */
  index(id: string): IndexRow | undefined {
    const r = this.exec("SELECT * FROM _ember_gidx_indexes WHERE index_id = ?", id)[0];
    return r && { ix: Number(r.ix), inc: r.inc as string, build: Number(r.build), ready: Number(r.ready), secret: r.secret as string | null, since: Number(r.since), shed: Number(r.shed) };
  }

  /** The index's row, which now knows of `build` and the secret its entries are made with. */
  heard(id: string, build: number, check: string): IndexRow {
    const row = this.index(id);
    if (!row) this.exec("INSERT INTO _ember_gidx_indexes (index_id, inc, build, ready, secret, since) VALUES (?, ?, ?, 0, ?, 0)", id, this.nonce(), build, check);
    else if (build > row.build) {
      this.exec("UPDATE _ember_gidx_indexes SET build = ?, secret = ? WHERE ix = ?", build, check, row.ix);
      // What was `ready` is of digests that this secret does not give.
      if (row.secret !== null && row.secret !== check) this.exec("UPDATE _ember_gidx_indexes SET ready = 0 WHERE ix = ?", row.ix);
    } else return row;
    return this.index(id)!;
  }

  private source(shard: string, index: string): Source | undefined {
    const r = this.exec("SELECT s.* FROM _ember_gidx_sources s JOIN _ember_gidx_indexes i ON i.ix = s.ix WHERE s.shard = ? AND i.index_id = ?", shard, index)[0];
    return r && { src: Number(r.src), ep: Number(r.ep), nonce: r.nonce as string, ver: Number(r.ver), more: r.more === 1, floor: Number(r.floor) };
  }

  /** A shard's call (§3.3 step 4), all or nothing in the caller's transaction. */
  receive(m: GidxMessage): GidxReply {
    const known = this.index(m.index);
    if (known && m.build < known.since) return { ok: false, why: "old" };
    // Acknowledged, the pairs would be gone from the shard, and under the right secret no lookup would find them.
    if (known && m.build <= known.build && known.secret !== null && known.secret !== m.check) return { ok: false, why: "secret" };
    let s: Omit<Source, "src"> & { src?: number } | undefined = this.source(m.shard, m.index);
    if (m.kind === "batch") {
      if (!s) return { ok: false, why: "unknown" };
      if (s.ep !== m.ep || s.nonce !== m.nonce) return { ok: false, why: "behind" };
    } else if (s?.nonce !== m.nonce) {
      // Also when it holds none: an opening that replaces one the bucket has lost since may be a late one.
      if ((s?.nonce ?? null) !== m.was) return { ok: false, why: "held", nonce: s?.nonce ?? null };
      if (s) s = { ...s, ep: s.ep + 1, nonce: m.nonce, ver: -1, more: true };
    }
    if (s && m.v < s.ver) return { ok: false, why: "behind" };
    const { ix, build } = this.heard(m.index, m.build, m.check);
    // A new source begins at the epoch of its number, which no source ever had: a late opening of a lane that the bucket
    // has forgotten since must not find the lane's own `(nonce, ep)` again, or the lane would go on as if nothing happened.
    const next = s ? 0 : 1 + Number(this.exec("SELECT COALESCE(MAX(seq), 0) AS n FROM sqlite_sequence WHERE name = '_ember_gidx_sources'")[0]!.n);
    s ??= { ep: next, nonce: m.nonce, ver: -1, more: true, floor: 0 };
    // At the mark's own version `more` only goes off: another call of that version may be a late one.
    const more = m.more && (m.v > s.ver || s.more);
    const row = [s.ep, s.nonce, m.v, flag(more), more ? s.floor : s.ep, build];
    const src = s.src ?? next;
    if (s.src === undefined) this.exec("INSERT INTO _ember_gidx_sources (ep, nonce, ver, more, floor, build, shard, ix, src) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ...row, m.shard, ix, src);
    else this.exec("UPDATE _ember_gidx_sources SET ep = ?, nonce = ?, ver = ?, more = ?, floor = ?, build = ? WHERE src = ?", ...row, src);
    for (const p of m.pairs) {
      if (p.present) this.exec("INSERT INTO _ember_gidx (ix, dk, src, id, ep) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET ep = excluded.ep WHERE ep <> excluded.ep", ix, p.dk, src, p.id, s.ep);
      else this.exec("DELETE FROM _ember_gidx WHERE ix = ? AND dk = ? AND src = ? AND id = ?", ix, p.dk, src, p.id);
    }
    // The floor rose above an epoch that may have left entries: not the source's first, which is its number.
    if (!more && s.ep > src && s.floor < s.ep) this.oweSweep(true);
    return { ok: true, ep: s.ep };
  }

  /**
   * One page of the claimants of a key (§3.4, §3.5). `complete` is about the index, not about this page.
   * `work`: the sources it went through, void ones too, and the rows it read.
   */
  lookup(l: GidxLookup, now = this.now()): { claimants: GlobalIndexClaimant[]; cursor: string | null; complete: boolean; work: { sources: number; rowsRead: number } } {
    const ix = this.index(l.index);
    if (!ix) return { claimants: [], cursor: null, complete: false, work: { sources: 0, rowsRead: 0 } };
    const from = l.cursor ? gidxCursor(l.cursor, l.dk) : { inc: ix.inc, src: 0 };
    if (!from) throw new RangeError("lookup: not a cursor of this key");
    // From before a loss: this page is the first one again, and says that the pages read do not add up.
    const same = from.inc === ix.inc;
    const after = same ? from.src : 0;
    // From source to source, not over their entries: one shard may have the key in a million rows. Those of a source that
    // does not count are not read. Those below a floor are, until the sweep has deleted them.
    const { rows, rowsRead } = this.driver.exec(
      `WITH RECURSIVE k (src, n) AS (
          SELECT (SELECT MIN(src) FROM _ember_gidx WHERE ix = ?1 AND dk = ?2 AND src > ?3), 1
          UNION ALL SELECT (SELECT MIN(src) FROM _ember_gidx WHERE ix = ?1 AND dk = ?2 AND src > k.src), n + 1 FROM k WHERE src IS NOT NULL AND n <= ${GIDX_PAGE})
        SELECT k.src, s.shard, CASE WHEN s.src IS NOT NULL THEN (SELECT json_group_array(id) FROM (SELECT id FROM _ember_gidx WHERE ix = ?1 AND dk = ?2 AND src = k.src AND ep >= s.floor ORDER BY id LIMIT ${GIDX_IDS + 1})) END AS ids
        FROM k LEFT JOIN _ember_gidx_sources s ON s.src = k.src AND s.build >= ?4 AND NOT (${IS_FORGOTTEN})
        WHERE k.src IS NOT NULL ORDER BY k.n`,
      ix.ix, l.dk, after, ix.ready,
    );
    // The one above the page only says that there is another.
    const cursor = rows.length > GIDX_PAGE ? `${ix.inc}:${rows[GIDX_PAGE - 1]!.src}:${cursorKey(l.dk)}` : null;
    const claimants = rows.slice(0, GIDX_PAGE).flatMap((r): GlobalIndexClaimant[] => {
      const ids = r.shard === null ? [] : (JSON.parse(r.ids as string) as GlobalIndexClaimant["ids"]);
      return ids.length ? [{ shard: r.shard as string, ids: ids.slice(0, GIDX_IDS), more: ids.length > GIDX_IDS }] : [];
    });
    // A version from before a removal, put back: the shards that run it are refused, so what they write is not here.
    const complete = same && ix.shed <= now && l.build > 0 && l.build >= ix.since && ix.ready >= l.build && ix.secret === l.check && this.exec("SELECT 1 AS x FROM _ember_gidx_sources WHERE ix = ? AND more = 1 AND build >= ? LIMIT 1", ix.ix, ix.ready).length === 0;
    return { claimants, cursor, complete, work: { sources: rows.length, rowsRead } };
  }

  /**
   * A delivery of `index` was refused: it is not complete before `until` (§3.5). Stored, since an idle bucket leaves the memory within
   * seconds. `step` later than asked, so that a bucket which refuses many writes once per `step`. False: nothing to write.
   */
  refused(index: string, until: number, step: number): boolean {
    const row = this.index(index);
    if (!row || row.shed >= until) return false;
    this.exec("UPDATE _ember_gidx_indexes SET shed = ? WHERE ix = ?", until + step, row.ix);
    return true;
  }

  // ---- builds (§3.7)

  /**
   * `build` begins, and `check` is of the secret its entries are made with. The same build with another secret loses its `inc`: the
   * shards that are done with it will not send their rows again. `inc`: what `ready` has to bring back. Before a shard can learn of the build (the CLI deploys after): a
   * bucket that lost what a shard had sent for it must have another `inc` by then.
   *
   * `since`: the number after the last removal of the index, which the registry keeps (0: there was none). A version
   * without the index told nobody of its writes, so from here on nothing that was sent before it counts.
   *
   * `least`: if it is above `build`, the registry went back or another deploy removed the index meanwhile. The CLI then
   * starts again with a number that is not below it.
   */
  announce(index: string, build: number, check: string, since = 0): { inc: string; least: number } {
    const row = this.heard(index, build, check);
    if (build === row.build && row.secret !== check) this.exec("UPDATE _ember_gidx_indexes SET secret = ?, ready = 0, inc = ? WHERE ix = ?", check, this.nonce(), row.ix);
    if (since > row.since) this.exec("UPDATE _ember_gidx_indexes SET since = ?, ready = 0, inc = ? WHERE ix = ?", since, this.nonce(), row.ix);
    const now = this.index(index)!;
    return { inc: now.inc, least: Math.max(now.build, now.since) };
  }

  /**
   * Every shard is done with `build`. False: this bucket lost its data, `ready` was taken back or the secret is another one,
   * since `announce`; or it never heard of `build`, so its sources cannot have it.
   */
  ready(index: string, build: number, inc: string, check: string): boolean {
    const row = this.index(index);
    if (!row || row.inc !== inc || build < row.since || build > row.build || row.secret !== check) return false;
    if (build >= row.ready) this.exec("UPDATE _ember_gidx_indexes SET ready = ? WHERE ix = ?", build, row.ix);
    if (this.exec("SELECT 1 AS x FROM _ember_gidx_sources WHERE ix = ? AND build < ? LIMIT 1", row.ix, build).length) this.oweSweep(false);
    return true;
  }

  /**
   * Before a version without the index takes traffic, for the removal with the number `upTo`: the index is not complete until
   * a new build is. False, and nothing changes: a later build came.
   */
  withdraw(index: string, upTo: number): boolean {
    const row = this.index(index);
    if (!row) return true;
    if (Math.max(row.build, row.since) > upTo) return row.build <= upTo;
    this.exec("UPDATE _ember_gidx_indexes SET ready = 0, inc = ? WHERE ix = ?", this.nonce(), row.ix);
    return true;
  }

  /**
   * The removal with the number `upTo`: from now on the bucket has nothing of the index and takes nothing of a build up to
   * that number, and `drop` deletes what it had. False: it is wanted again, a later build came.
   */
  remove(index: string, upTo: number): boolean {
    const row = this.index(index);
    if (row && Math.max(row.build, row.since) > upTo) return row.build <= upTo;
    if (row) this.exec("UPDATE _ember_gidx_indexes SET index_id = NULL WHERE ix = ?", row.ix);
    this.exec("INSERT INTO _ember_gidx_indexes (index_id, inc, build, ready, since) VALUES (?, ?, 0, 0, ?)", index, this.nonce(), upTo + 1);
    if (row) this.owed();
    return true;
  }

  /** Deletes `limit` rows of what was removed. False: nothing is left. */
  drop(limit: number): boolean {
    const ix = this.exec("SELECT ix FROM _ember_gidx_indexes WHERE index_id IS NULL LIMIT 1")[0]?.ix;
    if (ix === undefined) return false;
    if (this.exec("DELETE FROM _ember_gidx WHERE ix = ? AND (dk, src, id) IN (SELECT dk, src, id FROM _ember_gidx WHERE ix = ? LIMIT ?) RETURNING 1 AS x", ix, ix, limit).length) return true;
    if (this.exec("DELETE FROM _ember_gidx_sources WHERE src IN (SELECT src FROM _ember_gidx_sources WHERE ix = ? LIMIT ?) RETURNING 1 AS x", ix, limit).length) return true;
    this.exec("DELETE FROM _ember_gidx_indexes WHERE ix = ?", ix);
    return true;
  }

  /**
   * What the operator is shown of an index (§3.9), or null: the bucket never heard of it. `holding`: the first `limit` shards that
   * said more is coming, which keeps it incomplete. No count of entries: that would read each of them.
   */
  inspect(index: string, limit = 6): { build: number; ready: number; since: number; check: string | null; shed: number; holding: string[] } | null {
    const r = this.index(index);
    if (!r) return null;
    const holding = this.exec("SELECT shard FROM _ember_gidx_sources WHERE ix = ? AND more = 1 AND build >= ? LIMIT ?", r.ix, r.ready, limit).map((x) => x.shard as string);
    return { build: r.build, ready: r.ready, since: r.since, check: r.secret, shed: r.shed, holding };
  }

  // ---- erasure (§3.8)

  /** Whether the bucket keeps `shard`'s name, and was not told to forget it since. */
  known(shard: string): boolean {
    return this.exec(`SELECT 1 AS x FROM _ember_gidx_sources WHERE shard = ? AND NOT (${IS_FORGOTTEN}) AND ix IN (SELECT ix FROM _ember_gidx_indexes) LIMIT 1`, shard).length > 0;
  }

  /** Ends `shard`'s epochs from this side: its entries are void at once, and the sweep deletes them and its name. */
  forget(shard: string): boolean {
    const p = this.pass();
    const ended = this.exec(
      `UPDATE _ember_gidx_sources SET ep = ep + 1, nonce = ?, floor = ep + 1, more = 0, ver = ? WHERE shard = ? AND NOT (${IS_FORGOTTEN}) AND ix IN (SELECT ix FROM _ember_gidx_indexes) RETURNING src`,
      FORGOTTEN + this.nonce(), p ? p.pass + flag(p.cursor !== null) : 1, shard,
    );
    if (ended.length) this.oweSweep(false);
    return ended.length > 0 || this.exec(`SELECT 1 AS x FROM _ember_gidx_sources WHERE shard = ? AND ix IN (SELECT ix FROM _ember_gidx_indexes) LIMIT 1`, shard).length > 0;
  }

  private pass(): { pass: number; at: number; cursor: string | null; again: number } | undefined {
    const r = this.exec("SELECT * FROM _ember_gidx_sweep")[0];
    return r && { pass: Number(r.pass), at: Number(r.at), cursor: r.cursor as string | null, again: Number(r.again) };
  }

  /** A pass from the start, after the wait or at once. It never postpones one that is owed. */
  private oweSweep(wait: boolean): void {
    const p = this.pass();
    const at = wait ? this.now() + GIDX_SWEEP_MS : 0;
    const again = wait ? 1 : 2;
    if (!p) this.exec("INSERT INTO _ember_gidx_sweep (one, pass, at) VALUES (1, 1, ?)", at);
    else if (p.cursor === null && at < p.at) this.exec("UPDATE _ember_gidx_sweep SET at = ?", at);
    else {
      if (p.cursor !== null && p.again < again) this.exec("UPDATE _ember_gidx_sweep SET again = ?", again);
      return;
    }
    this.owed();
  }

  /** When `work` has something to do: never (null), or from this time on. */
  nextAt(): number | null {
    if (this.exec("SELECT 1 AS x FROM _ember_gidx_indexes WHERE index_id IS NULL LIMIT 1").length) return 0;
    const p = this.pass();
    return p ? (p.cursor === null ? p.at : 0) : null;
  }

  /** Whether something is still here that was asked to go: a removed index, or a forgotten shard's entries and name. */
  erasing(): boolean {
    return this.exec(`SELECT 1 AS x FROM _ember_gidx_indexes WHERE index_id IS NULL UNION ALL SELECT 1 FROM _ember_gidx_sources WHERE ${IS_FORGOTTEN} LIMIT 1`).length > 0;
  }

  /** One turn of what is due, over `limit` rows: what was removed, then the sweep. Answers `nextAt`. */
  work(limit: number): number | null {
    const p = this.drop(limit) ? undefined : this.pass();
    if (p && (p.cursor !== null || p.at <= this.now())) {
      const next = this.sweep(p.pass, p.cursor, limit);
      if (next !== null) this.exec("UPDATE _ember_gidx_sweep SET cursor = ?", next);
      else if (p.again) this.exec("UPDATE _ember_gidx_sweep SET pass = pass + 1, at = ?, cursor = NULL, again = 0", p.again === 1 ? this.now() + GIDX_SWEEP_MS : 0);
      else this.exec("DELETE FROM _ember_gidx_sweep");
    }
    return this.nextAt();
  }

  /**
   * One turn of the pass, over `limit` entries in key order: deletes the void ones. Goes on from `cursor` (null: from the
   * start) and answers the next, or null when the pass is over. When it has seen every entry, it deletes the sources that
   * were forgotten before it began, `limit` a turn: it saw all that they had.
   */
  private sweep(pass: number, cursor: string | null, limit: number): string | null {
    type At = { ix: number; dk: string; src: number; id: string };
    const hex = (x: Uint8Array) => [...x].map((y) => y.toString(16).padStart(2, "0")).join("");
    const at: At = cursor ? (JSON.parse(cursor) as At) : { ix: 0, dk: "", src: 0, id: "" };
    const rows = this.exec(
      `SELECT e.*, s.src IS NULL OR e.ep < s.floor OR s.build < i.ready AS void FROM _ember_gidx e
        LEFT JOIN _ember_gidx_sources s ON s.src = e.src LEFT JOIN _ember_gidx_indexes i ON i.ix = e.ix
        WHERE (e.ix, e.dk, e.src, e.id) > (?, ?, ?, ?) ORDER BY e.ix, e.dk, e.src, e.id LIMIT ?`,
      at.ix, idBytes(at.dk), at.src, at.id, limit,
    );
    for (const r of rows) if (r.void === 1) this.exec("DELETE FROM _ember_gidx WHERE ix = ? AND dk = ? AND src = ? AND id = ?", r.ix!, r.dk!, r.src!, r.id!);
    const last = rows[limit - 1];
    if (last) return JSON.stringify({ ix: Number(last.ix), dk: hex(last.dk as Uint8Array), src: Number(last.src), id: last.id as string });
    const names = this.exec(`DELETE FROM _ember_gidx_sources WHERE src IN (SELECT src FROM _ember_gidx_sources WHERE ${IS_FORGOTTEN} AND ver <= ? LIMIT ?) RETURNING 1 AS x`, pass, limit);
    return names.length === limit ? JSON.stringify(at) : null;
  }
}
