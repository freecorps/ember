// A projection's two sides over SQL (docs/design/projections.md §2, #249): the source shard's mark, and the rows of a
// bucket. The buckets are those of the global indexes (gidx.ts), and a projection's builds go by an index's rules there:
// `announce`, `ready`, `withdraw` and `remove` of `GidxBucket` take a projection's id as they take an index's. The decisions
// are projection-rules.ts. The caller opens the transactions, sends the calls and keeps the alarm.

import type { JSONValue } from "@freecorps/ember-values";
import type { GidxBucket } from "./gidx.ts";
import type { ProjectionManifest } from "./projection.ts";
import { adopt, answered, broken, failed, isComplete, isVoid, judge, NO_PROJECTION, stampOf, suspect, touch, type ProjectionReply, type ProjectionStamp, type ProjectionState } from "./projection-rules.ts";
import { hex, hexToBytes } from "./sigv4.ts";
import type { SqlDriver, SqlRow, SqlValue } from "./driver.ts";

/** A row on its way to a bucket. `order`: the keys of the fields that lists are ordered by (`encodeKey`). */
export type ProjectionCall = ProjectionStamp & { proj: string; value: JSONValue; order: Record<string, Uint8Array> };
export type { ProjectionReply } from "./projection-rules.ts";
/** A call as the bucket gets it: with the source shard's name. */
export type ProjectionMessage = ProjectionCall & { shard: string };

const randomNonce = (): string => hex(crypto.getRandomValues(new Uint8Array(12)));

// ------------------------------------------------------------------------------------------------ the source shard

export const PROJECTION_SOURCE_DDL: readonly string[] = [
  // One row per projection: `ProjectionState`, and the engine's epoch that it belongs to.
  `CREATE TABLE IF NOT EXISTS _ember_proj_state (proj TEXT PRIMARY KEY, epoch TEXT NOT NULL, build INTEGER NOT NULL, version INTEGER NOT NULL, nonce TEXT NOT NULL, held TEXT,
    done INTEGER NOT NULL, due REAL, attempts INTEGER NOT NULL, error TEXT) WITHOUT ROWID`,
];

export type ProjectionSourceOptions = {
  /** The projections whose `shard` is this one's kind. */
  projections: readonly ProjectionManifest[];
  /** The build of a projection in the env. 0: the buckets were not told of it, so its shards keep their marks and send nothing. */
  buildOf(id: string): number;
  /** The wait after that many failures, in ms. */
  backoffMs(attempts: number): number;
  /** Whether a table has no row. */
  empty(table: string): boolean;
  nonce?: () => string;
};

/** A run that `begin` allowed. `counted`: its failure is on disk already. */
type Run = { at: number; counted: boolean; touched: boolean; sent: ProjectionStamp | null };

/** The source shard's side. What it holds in memory can be lost at each moment: the mark is on disk until the answer. */
export class ProjectionSource {
  private readonly byId: ReadonlyMap<string, ProjectionManifest>;
  private readonly runs = new Map<string, Run>();
  /** The projections whose `map` ran since the boot: an overdue mark of theirs is no sign of a crash. */
  private readonly tried = new Set<string>();
  private readonly nonce: () => string;

  constructor(
    private readonly driver: SqlDriver,
    private readonly o: ProjectionSourceOptions,
  ) {
    this.byId = new Map(o.projections.map((p) => [p.id, p]));
    this.nonce = o.nonce ?? randomNonce;
  }

  private readonly exec = (sql: string, ...p: SqlValue[]): SqlRow[] => this.driver.exec(sql, ...p).rows;

  private hasTable(): boolean {
    return this.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_ember_proj_state'").length > 0;
  }

  private load(id: string): (ProjectionState & { epoch: string }) | undefined {
    const r = this.exec("SELECT * FROM _ember_proj_state WHERE proj = ?", id)[0];
    return (
      r && {
        epoch: r.epoch as string,
        build: Number(r.build),
        version: Number(r.version),
        nonce: r.nonce as string,
        held: r.held as string | null,
        done: Number(r.done),
        due: r.due === null ? null : Number(r.due),
        attempts: Number(r.attempts),
        error: r.error as string | null,
      }
    );
  }

  private save(id: string, s: ProjectionState, epoch: string): void {
    this.exec("INSERT OR REPLACE INTO _ember_proj_state (proj, epoch, build, version, nonce, held, done, due, attempts, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", id, epoch, s.build, s.version, s.nonce, s.held, s.done, s.due, s.attempts, s.error);
  }

  private now(p: ProjectionManifest) {
    return { build: this.o.buildOf(p.id), version: p.version };
  }

  /**
   * At every boot, once the schema is migrated and before the first commit, in a transaction: the state follows the env's
   * builds, the code's versions and the engine's epoch. Whether it wrote.
   */
  open(epoch: string, at: number): boolean {
    this.forgetRuns();
    this.tried.clear();
    const there = this.hasTable();
    if (!there && !this.byId.size) return false;
    if (!there) for (const s of PROJECTION_SOURCE_DDL) this.exec(s);
    let wrote = !there;
    for (const [id, p] of this.byId) {
      const s = this.load(id);
      const next = s && s.epoch !== epoch ? broken(s, this.now(p), this.nonce, at) : adopt(s ?? NO_PROJECTION, this.now(p), this.nonce, at, p.from.every((t) => this.o.empty(t)));
      if (next) this.save(id, next, epoch);
      wrote ||= !!next;
    }
    // A version without the projection marks nothing. So when it comes back, with the same build too, its row is sent again.
    for (const r of this.exec("SELECT proj FROM _ember_proj_state WHERE build <> ?", NO_PROJECTION.build)) {
      if (this.byId.has(r.proj as string)) continue;
      this.exec("UPDATE _ember_proj_state SET build = ?, due = COALESCE(due, ?) WHERE proj = ?", NO_PROJECTION.build, at, r.proj!);
      wrote = true;
    }
    return wrote;
  }

  /**
   * In the transaction that breaks the history (a restore): also for a projection that the shard, as of now, never had, since
   * the bucket may hold a row of what was.
   */
  broken(epoch: string, at: number): void {
    this.forgetRuns();
    if (!this.byId.size && !this.hasTable()) return;
    for (const s of PROJECTION_SOURCE_DDL) this.exec(s);
    for (const [id, p] of this.byId) this.save(id, broken(this.load(id) ?? NO_PROJECTION, this.now(p), this.nonce, at), epoch);
  }

  /** The tables changed without a commit of their own (a migration that rewrites rows): the same version is another value now. */
  rewritten(tables: ReadonlySet<string>, at: number): boolean {
    let wrote = false;
    for (const [id, p] of this.byId) {
      const s = p.from.some((t) => tables.has(t)) ? this.load(id) : undefined;
      if (!s) continue;
      this.runs.delete(id);
      this.save(id, broken(s, this.now(p), this.nonce, at), s.epoch);
      wrote = true;
    }
    return wrote;
  }

  /** An import's step gives the engine a new epoch but no new history. */
  carry(from: string, to: string): void {
    if (this.hasTable()) this.exec("UPDATE _ember_proj_state SET epoch = ? WHERE epoch = ?", to, from);
  }

  /** Every run under way is over for this side: its answer finds none. After a restore or an aborted transaction. */
  forgetRuns(): void {
    this.runs.clear();
  }

  /** In a commit's transaction: the first change since the last run marks its projections. Whether it wrote. */
  touched(tables: ReadonlySet<string>, at: number): boolean {
    let wrote = false;
    for (const [id, p] of this.byId) {
      if (!p.from.some((t) => tables.has(t))) continue;
      const run = this.runs.get(id);
      // Also when this commit rolls back: one run too many.
      if (run) run.touched = true;
      const s = this.load(id)!;
      const next = touch(s, at + p.debounceMs);
      if (next) this.save(id, next, s.epoch);
      wrote ||= !!next;
    }
    return wrote;
  }

  /** When `begin` has something to run (null: never). A projection whose run is under way waits for its end. */
  nextAt(): number | null {
    let at: number | null = null;
    for (const { due } of this.waiting()) if (at === null || due < at) at = due;
    return at;
  }

  private waiting(): Array<{ p: ProjectionManifest; due: number }> {
    if (!this.byId.size) return [];
    return this.exec("SELECT proj, due FROM _ember_proj_state WHERE due IS NOT NULL AND build > 0 ORDER BY due, proj").flatMap((r) => {
      const p = this.byId.get(r.proj as string);
      return p && !this.runs.has(p.id) ? [{ p, due: Number(r.due) }] : [];
    });
  }

  /**
   * The next projection whose `map` is to run at `at`, or null. `sync`: it was counted as a failure just now, since an
   * earlier run may have ended the isolate, and that has to be on disk before `map` runs.
   */
  begin(at: number): { id: string; name: string; sync: boolean } | null {
    const next = this.waiting()[0];
    if (!next || next.due > at) return null;
    const { p } = next;
    const s = this.load(p.id)!;
    const counted = !this.tried.has(p.id) && suspect(s, at);
    if (counted) this.save(p.id, failed(s, s.error ?? "the shard restarted while the projection was due", s.attempts + 1, at + this.o.backoffMs(s.attempts + 1)), s.epoch);
    this.tried.add(p.id);
    this.runs.set(p.id, { at, counted, touched: false, sent: null });
    return { id: p.id, name: p.name, sync: counted };
  }

  /** The call for what `map` gave at the shard's version `v`; null: the run is over (`forgetRuns`). In the turn in which `map` ran. */
  call(id: string, v: number, value: JSONValue, order: Record<string, Uint8Array>): ProjectionCall | null {
    const run = this.runs.get(id);
    if (!run) return null;
    run.touched = false;
    run.sent = stampOf(this.load(id)!, v);
    return { ...run.sent, proj: id, value, order };
  }

  /** The bucket's answer to `call`. One to an earlier call finds another run, or none, and changes nothing. */
  answer(call: ProjectionCall, r: ProjectionReply, at: number): void {
    if (!r.ok && r.why === "old") return this.failed(call.proj, "the projection was removed since this version was deployed", at, call);
    const run = this.runOf(call.proj, call);
    if (!run) return;
    this.runs.delete(call.proj);
    const s = this.load(call.proj)!;
    this.save(call.proj, answered(s, run.sent!, r, run.touched ? at + this.byId.get(call.proj)!.debounceMs : null, this.nonce, at), s.epoch);
  }

  /** `map` threw, or the call had no answer. The row in the bucket stays, as old as it is. */
  failed(id: string, error: string, at: number, call?: ProjectionCall): void {
    const run = this.runOf(id, call);
    if (!run) return;
    this.runs.delete(id);
    const s = this.load(id)!;
    const attempts = run.counted ? s.attempts : s.attempts + 1;
    this.save(id, failed(s, error.slice(0, 500), attempts, at + this.o.backoffMs(attempts)), s.epoch);
  }

  private runOf(id: string, call: ProjectionCall | undefined): Run | undefined {
    const run = this.runs.get(id);
    return run && (!call || (run.sent?.nonce === call.nonce && run.sent.v === call.v && run.sent.was === call.was)) ? run : undefined;
  }

  /** Per projection: the build that this shard is done with (0: its row is still to be sent). The walk of a build asks this. */
  builds(): Map<string, number> {
    return new Map([...this.byId.keys()].map((id) => [id, this.load(id)?.done ?? 0]));
  }

  /** For `inspect()`: since when the row is due, and why it was not sent. */
  lag(id: string): { due: number | null; attempts: number; error: string | null } {
    const s = this.byId.has(id) && this.hasTable() ? this.load(id) : undefined;
    return { due: s?.due ?? null, attempts: s?.attempts ?? 0, error: s?.error ?? null };
  }
}

// ------------------------------------------------------------------------------------------------ the bucket

/** How long the mark of a forgotten shard stays: longer than any call can still be on its way. */
export const PROJECTION_GONE_MS = 3_600_000;
export const PROJECTION_PAGE = 100;
/** How the nonce of a forgotten shard's mark begins. A shard's own begins with a hex digit. */
const FORGOTTEN = "-";

export const PROJECTION_BUCKET_DDL: readonly string[] = [
  // `ix`: the projection's number in `_ember_gidx_indexes`, never given twice. `ord`: the keys of its rows in `_ember_proj_ord`, as
  // JSON pairs [field, hex]. `at`: when the bucket took the value. `gone`: when the shard was forgotten; the value is then null.
  `CREATE TABLE IF NOT EXISTS _ember_proj (ix INTEGER NOT NULL, shard TEXT NOT NULL, nonce TEXT NOT NULL, v INTEGER NOT NULL, build INTEGER NOT NULL, version INTEGER NOT NULL,
    value TEXT NOT NULL, ord TEXT NOT NULL, at REAL NOT NULL, gone REAL, PRIMARY KEY (ix, shard)) WITHOUT ROWID`,
  // What a sweep and `complete` look for. Their columns change with a build, not with a value.
  "CREATE INDEX IF NOT EXISTS _ember_proj_build ON _ember_proj (ix, build)",
  "CREATE INDEX IF NOT EXISTS _ember_proj_version ON _ember_proj (ix, version)",
  "CREATE INDEX IF NOT EXISTS _ember_proj_gone ON _ember_proj (gone) WHERE gone IS NOT NULL",
  "CREATE TABLE IF NOT EXISTS _ember_proj_ord (ix INTEGER NOT NULL, f TEXT NOT NULL, key BLOB NOT NULL, shard TEXT NOT NULL, PRIMARY KEY (ix, f, key, shard)) WITHOUT ROWID",
];

/** Who asks: the build and the `version` that their deploy knows. */
export type ProjectionAsk = { proj: string; build: number; version: number };
/** `at`: when the bucket took it. */
export type ProjectionRead = { shard: string; value: JSONValue; at: number };
/** A row of a list. `key`: its place in the order (null: by the shard's name). */
export type ProjectionListed = ProjectionRead & { key: Uint8Array | null };
export type ProjectionPlace = { key: Uint8Array | null; shard: string };

/** A bucket's side. `registry`: the same object's index bucket, which keeps the builds. `owed` runs in the transaction that makes work. */
export class ProjectionBucket {
  constructor(
    private readonly driver: SqlDriver,
    private readonly registry: GidxBucket,
    private readonly owed: () => void = () => {},
    private readonly nonce: () => string = randomNonce,
  ) {}

  private readonly exec = (sql: string, ...p: SqlValue[]): SqlRow[] => this.driver.exec(sql, ...p).rows;

  /** A shard's row, in the caller's transaction. */
  receive(m: ProjectionMessage, at: number): ProjectionReply {
    const known = this.registry.index(m.proj);
    if (known && m.build < known.since) return { ok: false, why: "old" };
    const row = known && this.exec("SELECT nonce, v, value, ord FROM _ember_proj WHERE ix = ? AND shard = ?", known.ix, m.shard)[0];
    const value = JSON.stringify(m.value);
    // Also when nothing is taken: the `inc` that a shard without a row has to name is of this line.
    const { ix, inc, build } = this.registry.heard(m.proj, m.build, "");
    const verdict = judge(row && { nonce: row.nonce as string, v: Number(row.v), same: row.value === value }, m, inc);
    if (verdict !== "take") return verdict;
    const order = Object.entries(m.order).map(([f, key]): [string, string] => [f, hex(key)]);
    this.reorder(ix, m.shard, row ? (JSON.parse(row.ord as string) as [string, string][]) : [], order);
    this.exec("INSERT OR REPLACE INTO _ember_proj (ix, shard, nonce, v, build, version, value, ord, at, gone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)", ix, m.shard, m.nonce, m.v, build, m.version, value, JSON.stringify(order), at);
    return { ok: true };
  }

  private reorder(ix: number, shard: string, from: ReadonlyArray<readonly [string, string]>, to: ReadonlyArray<readonly [string, string]>): void {
    const has = (l: typeof from, [f, key]: readonly [string, string]) => l.some((x) => x[0] === f && x[1] === key);
    for (const x of from) if (!has(to, x)) this.exec("DELETE FROM _ember_proj_ord WHERE ix = ? AND f = ? AND key = ? AND shard = ?", ix, x[0], hexToBytes(x[1]), shard);
    for (const x of to) if (!has(from, x)) this.exec("INSERT INTO _ember_proj_ord (ix, f, key, shard) VALUES (?, ?, ?, ?)", ix, x[0], hexToBytes(x[1]), shard);
  }

  /**
   * The rows of `shards`, all of this bucket. `complete`: a shard that is not in `rows` has none. False: a row may be
   * missing or left over (a build is running, the bucket lost its data), or is another `version`'s.
   */
  get(q: ProjectionAsk & { shards: readonly string[] }, at: number): { rows: ProjectionRead[]; complete: boolean } {
    const heard = this.registry.index(q.proj);
    if (!heard) return { rows: [], complete: false };
    const found = this.exec("SELECT shard, value, at, version FROM _ember_proj WHERE ix = ? AND shard IN (SELECT value FROM json_each(?)) AND build >= ? AND gone IS NULL ORDER BY shard", heard.ix, JSON.stringify(q.shards), heard.ready);
    const rows = found.filter((r) => Number(r.version) === q.version);
    return { rows: rows.map(readOf), complete: isComplete(heard, q, rows.length < found.length, at) };
  }

  /**
   * A page of every shard's row, by the value's field `order` (null: by the shard's name), after `after`. `complete` as in
   * `get`, of the whole bucket. A row that changes between two pages can be on both, or on none.
   */
  list(q: ProjectionAsk & { order: string | null; desc: boolean; after: ProjectionPlace | null; limit: number }, at: number): { rows: ProjectionListed[]; more: boolean; complete: boolean } {
    const heard = this.registry.index(q.proj);
    if (!heard) return { rows: [], more: false, complete: false };
    const limit = Math.max(1, Math.min(q.limit, PROJECTION_PAGE));
    const [op, dir] = q.desc ? ["<", "DESC"] : [">", "ASC"];
    const live = "p.version = ? AND p.build >= ? AND p.gone IS NULL";
    const found =
      q.order === null
        ? this.exec(`SELECT p.shard, p.value, p.at, NULL AS key FROM _ember_proj p WHERE p.ix = ? ${q.after ? `AND p.shard ${op} ?` : ""} AND ${live} ORDER BY p.shard ${dir} LIMIT ?`, heard.ix, ...(q.after ? [q.after.shard] : []), q.version, heard.ready, limit + 1)
        : this.exec(
            `SELECT p.shard, p.value, p.at, o.key FROM _ember_proj_ord o JOIN _ember_proj p ON p.ix = o.ix AND p.shard = o.shard
              WHERE o.ix = ? AND o.f = ? ${q.after ? `AND (o.key, o.shard) ${op} (?, ?)` : ""} AND ${live} ORDER BY o.key ${dir}, o.shard ${dir} LIMIT ?`,
            heard.ix, q.order, ...(q.after ? [q.after.key!, q.after.shard] : []), q.version, heard.ready, limit + 1,
          );
    const ready = isComplete(heard, q, false, at);
    // Two ranges, each at its first row: the rows of the asked version are not read for it.
    const others = ready && ["<", ">"].some((other) => this.exec(`SELECT 1 AS x FROM _ember_proj WHERE ix = ? AND version ${other} ? AND build >= ? AND gone IS NULL LIMIT 1`, heard.ix, q.version, heard.ready).length > 0);
    return { rows: found.slice(0, limit).map((r) => ({ ...readOf(r), key: r.key === null ? null : new Uint8Array(r.key as Uint8Array) })), more: found.length > limit, complete: ready && !others };
  }

  /**
   * The shard's tenant was deleted: its rows go at once, since they are in clear. A mark stays in the place of each of the
   * projections `ids`, so that a call that was on its way does not bring the row back. A shard that goes on after this sends
   * its row again with its next change.
   */
  forget(shard: string, ids: readonly string[], at: number): void {
    const mark = (ix: number) =>
      this.exec("INSERT OR REPLACE INTO _ember_proj (ix, shard, nonce, v, build, version, value, ord, at, gone) VALUES (?, ?, ?, 0, 0, 0, 'null', '[]', ?, ?)", ix, shard, FORGOTTEN + this.nonce(), at, at);
    const known = new Set(ids.flatMap((id) => this.registry.index(id)?.ix ?? []));
    for (const ix of this.numbers()) {
      const row = this.exec("SELECT ord, gone FROM _ember_proj WHERE ix = ? AND shard = ?", ix, shard)[0];
      if (!row) continue;
      known.delete(ix);
      if (row.gone !== null) continue;
      this.reorder(ix, shard, JSON.parse(row.ord as string) as [string, string][], []);
      mark(ix);
    }
    for (const ix of known) mark(ix);
    this.owed();
  }

  /** The projections that have a row here, removed ones too. */
  private numbers(): number[] {
    const out: number[] = [];
    for (let ix: SqlValue | undefined = this.exec("SELECT MIN(ix) AS ix FROM _ember_proj")[0]!.ix; ix !== null && ix !== undefined; ix = this.exec("SELECT MIN(ix) AS ix FROM _ember_proj WHERE ix > ?", ix)[0]!.ix) out.push(Number(ix));
    return out;
  }

  /** Rows that nobody can read: of a removed projection, of shards that a finished build did not find, and old marks. */
  private leftover(limit: number, at: number): SqlRow[] {
    for (const ix of this.numbers()) {
      const heard = this.exec("SELECT ready FROM _ember_gidx_indexes WHERE ix = ? AND index_id IS NOT NULL", ix)[0];
      const rows = heard ? this.exec("SELECT ix, shard, ord FROM _ember_proj WHERE ix = ? AND build < ? AND gone IS NULL LIMIT ?", ix, heard.ready!, limit) : this.exec("SELECT ix, shard, ord FROM _ember_proj WHERE ix = ? LIMIT ?", ix, limit);
      if (rows.length) return rows;
    }
    return this.exec("SELECT ix, shard, ord FROM _ember_proj WHERE gone <= ? LIMIT ?", at - PROJECTION_GONE_MS, limit);
  }

  /** When `work` has something to do: never (null), or from this time on. */
  nextAt(at: number): number | null {
    if (this.leftover(1, at).length) return at;
    const gone = this.exec("SELECT MIN(gone) AS gone FROM _ember_proj WHERE gone IS NOT NULL")[0]!.gone;
    return gone === null || gone === undefined ? null : Number(gone) + PROJECTION_GONE_MS;
  }

  /** One turn: deletes up to `limit` leftover rows. Answers `nextAt`. */
  work(limit: number, at: number): number | null {
    for (const r of this.leftover(limit, at)) {
      this.reorder(Number(r.ix), r.shard as string, JSON.parse(r.ord as string) as [string, string][], []);
      this.exec("DELETE FROM _ember_proj WHERE ix = ? AND shard = ?", r.ix!, r.shard!);
    }
    return this.nextAt(at);
  }
}

const readOf = (r: SqlRow): ProjectionRead => ({ shard: r.shard as string, value: JSON.parse(r.value as string) as JSONValue, at: Number(r.at) });
