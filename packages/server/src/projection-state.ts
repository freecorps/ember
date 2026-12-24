// A projection's two sides over SQL (docs/design/projections.md §2, #249): the source shard's mark, and the rows of a
// bucket. The buckets are those of the global indexes (gidx.ts), and a projection's builds go by an index's rules there:
// `announce`, `ready`, `withdraw` and `remove` of `GidxBucket` take a projection's id as they take an index's. The decisions
// are projection-rules.ts. The caller opens the transactions, sends the calls and keeps the alarm.

import type { JSONValue } from "@freecorps/ember-values";
import type { GidxBucket } from "./gidx.ts";
import type { ProjectionManifest } from "./projection.ts";
import { ProjectionFeed, PROJECTION_FEED_DDL, type ProjectionHopAsk, type ProjectionHopRow } from "./projection-feed.ts";
import type { HopAnswer } from "./projection-hop.ts";
import { adopt, answered, broken, failed, isComplete, judge, NO_PROJECTION, stampOf, stands, suspect, tells, touch, type ProjectionReply, type ProjectionStamp, type ProjectionState } from "./projection-rules.ts";
import { hex, hexToBytes } from "./sigv4.ts";
import type { SqlDriver, SqlRow, SqlValue } from "./driver.ts";

/** A row as `map` gives it. `order`: the keys of the fields that lists are ordered by (`encodeKey`). */
export type ProjectionValue = { value: JSONValue; order: Record<string, Uint8Array> };
/** What a shard tells its bucket. No error text: it can hold data, and stays in the shard (`lag`). `to`: the projection has a named target, and the bucket keeps a feed for it. */
export type ProjectionCall = ProjectionStamp & { proj: string; to?: true } & (({ says: "value" } & ProjectionValue) | { says: "none" | "failing" });
export type { ProjectionReply } from "./projection-rules.ts";
/** A call as the bucket gets it: with the source shard's name. */
export type ProjectionMessage = ProjectionCall & { shard: string };

const randomNonce = (): string => hex(crypto.getRandomValues(new Uint8Array(12)));

// ------------------------------------------------------------------------------------------------ the source shard

export const PROJECTION_SOURCE_DDL: readonly string[] = [
  // One row per projection: `ProjectionState`, and the engine's epoch that it belongs to.
  `CREATE TABLE IF NOT EXISTS _ember_proj_state (proj TEXT PRIMARY KEY, epoch TEXT NOT NULL, build INTEGER NOT NULL, version INTEGER NOT NULL, nonce TEXT NOT NULL, held TEXT,
    done INTEGER NOT NULL, due REAL, attempts INTEGER NOT NULL, error TEXT, failing INTEGER NOT NULL) WITHOUT ROWID`,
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

/** The longest that a mark waits after a start, beside its window: a clock that was ahead at a commit must not leave a row waiting for days. */
export const PROJECTION_WAIT_MS = 60_000;

/** A run that `begin` allowed. `counted`: its failure is on disk already. `again`: a call of it, or the last one of the run before, was answered `held`. */
type Run = { counted: boolean; touched: boolean; sent: ProjectionCall | null; again: boolean };

/** The source shard's side. What it holds in memory can be lost at each moment: the mark is on disk until the answer. */
export class ProjectionSource {
  private readonly byId: ReadonlyMap<string, ProjectionManifest>;
  private readonly runs = new Map<string, Run>();
  /** The projections whose `map` ran since the boot: an overdue mark of theirs is no sign of a crash. */
  private readonly tried = new Set<string>();
  /** The projections known to have a mark on disk, so that the commits of an open window read nothing. */
  private readonly marked = new Set<string>();
  /** The projections whose last run ended with a value that was `held` after a commit. */
  private readonly refused = new Set<string>();
  private there: boolean | undefined;
  private readonly nonce: () => string;

  constructor(
    private readonly driver: SqlDriver,
    private readonly o: ProjectionSourceOptions,
  ) {
    this.byId = new Map(o.projections.map((p) => [p.id, p]));
    this.nonce = o.nonce ?? randomNonce;
  }

  private readonly exec = (sql: string, ...p: SqlValue[]): SqlRow[] => this.driver.exec(sql, ...p).rows;

  /** Asked again until it is there: a transaction that made it can roll back. */
  private hasTable(): boolean {
    return (this.there ||= this.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_ember_proj_state'").length > 0);
  }

  private load(id: string): (ProjectionState & { epoch: string }) | undefined {
    if (!this.hasTable()) return undefined;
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
        failing: r.failing === 1,
      }
    );
  }

  private save(id: string, s: ProjectionState, epoch: string): void {
    this.exec("INSERT OR REPLACE INTO _ember_proj_state (proj, epoch, build, version, nonce, held, done, due, attempts, error, failing) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", id, epoch, s.build, s.version, s.nonce, s.held, s.done, s.due, s.attempts, s.error, s.failing ? 1 : 0);
    if (s.due === null) this.marked.delete(id);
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
      let next = s && s.epoch !== epoch ? broken(s, this.now(p), this.nonce, at) : adopt(s ?? NO_PROJECTION, this.now(p), this.nonce, at, this.isEmpty(p));
      const latest = at + Math.max(p.debounceMs, PROJECTION_WAIT_MS);
      if (!next && s && s.due !== null && s.due > latest) next = { ...s, due: latest };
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
    for (const [id, p] of this.byId) this.save(id, broken(this.load(id), this.now(p), this.nonce, at), epoch);
  }

  /**
   * The tables changed without a commit of their own (a migration that rewrites rows; null: any may have): the same version
   * is another value now. A shard without rows that the bucket has no row of still has nothing to send. Before `open` made
   * the state, there is nothing to change: it sends every row then.
   */
  rewritten(tables: ReadonlySet<string> | null, at: number): boolean {
    let wrote = false;
    for (const [id, p] of this.byId) {
      const s = !tables || p.from.some((t) => tables.has(t)) ? this.load(id) : undefined;
      if (!s || (s.held === null && s.due === null && this.isEmpty(p))) continue;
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
    this.refused.clear();
    this.marked.clear();
  }

  /** After a transaction, or a part of one, that rolled back: what it marked is not on disk. */
  rolledBack(): void {
    this.marked.clear();
    this.there = undefined;
  }

  /** The shard has no row in any table of `from`. */
  isEmpty(p: ProjectionManifest): boolean {
    return p.from.every((t) => this.o.empty(t));
  }

  /** In a commit's transaction, after `open`: the first change since the last run marks its projections. Whether it wrote. */
  touched(tables: ReadonlySet<string>, at: number): boolean {
    let wrote = false;
    for (const [id, p] of this.byId) {
      if (!p.from.some((t) => tables.has(t))) continue;
      const run = this.runs.get(id);
      // Also when this commit rolls back: one run too many.
      if (run) run.touched = true;
      if (this.marked.has(id)) continue;
      const s = this.load(id);
      if (!s) throw new Error("ProjectionSource.touched before open");
      const next = touch(s, at + p.debounceMs);
      if (next) this.save(id, next, s.epoch);
      this.marked.add(id);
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
    if (!this.byId.size || !this.hasTable()) return [];
    return this.exec("SELECT proj, due FROM _ember_proj_state WHERE due IS NOT NULL AND build > 0 ORDER BY due, proj").flatMap((r) => {
      const p = this.byId.get(r.proj as string);
      return p && !this.runs.has(p.id) ? [{ p, due: Number(r.due) }] : [];
    });
  }

  /**
   * The next projection whose `map` is to run at `at`, or null. `sync`: it was counted as a failure just now, since an
   * earlier run may have ended the isolate, and that has to be on disk before `call` runs `map`.
   */
  begin(at: number): { id: string; name: string; sync: boolean } | null {
    const next = this.waiting()[0];
    if (!next || next.due > at) return null;
    const { p } = next;
    const s = this.load(p.id)!;
    const counted = !this.tried.has(p.id) && suspect(s, at);
    if (counted) this.save(p.id, failed(s, s.error ?? "the shard restarted while the projection was due", s.attempts + 1, at + this.o.backoffMs(s.attempts + 1)), s.epoch);
    this.tried.add(p.id);
    this.runs.set(p.id, { counted, touched: false, sent: null, again: this.refused.delete(p.id) });
    return { id: p.id, name: p.name, sync: counted };
  }

  /**
   * What to send of a run, at the shard's version `v`: what `map` gives, or that the shard is empty, or that `map` fails. Null: nothing, since the run is over (`forgetRuns`), or `map` threw and the bucket need not know
   * yet. In a transaction, and what it wrote has to be on disk before the call goes out. A run that comes after what looks like a killed one tells the bucket first, if it has to know, and runs `map` in
   * the next.
   */
  call(id: string, v: number, at: number, map: () => ProjectionValue): ProjectionCall | null {
    const run = this.runs.get(id);
    if (!run) return null;
    run.touched = false;
    const s = this.load(id)!;
    const send = (c: { says: "none" | "failing" } | ({ says: "value" } & ProjectionValue)): ProjectionCall => (run.sent = { ...stampOf(s, v), proj: id, ...(p.to ? { to: true as const } : {}), ...c });
    const p = this.byId.get(id)!;
    if (this.isEmpty(p)) return send({ says: "none" });
    if (run.counted && !s.failing && tells(s)) return send({ says: "failing" });
    let row: ProjectionValue;
    try {
      row = map();
    } catch (e) {
      const after = this.failure(s, run, e instanceof Error ? e.message : String(e), at);
      this.save(id, after, s.epoch);
      if (tells(after)) return send({ says: "failing" });
      this.runs.delete(id);
      return null;
    }
    return send({ says: "value", ...row });
  }

  private failure(s: ProjectionState, run: Run, error: string, at: number): ProjectionState {
    const attempts = run.counted ? s.attempts : s.attempts + 1;
    return failed(s, error.slice(0, 500), attempts, at + this.o.backoffMs(attempts));
  }

  /**
   * The bucket's answer to `call`, in a transaction. The call to send next, at once, or null: the run is over. An answer to
   * an earlier call finds another run, or none, and changes nothing.
   */
  answer(call: ProjectionCall, r: ProjectionReply, at: number): ProjectionCall | null {
    if (!r.ok && r.why === "old") return this.failed(call, "the projection was removed since this version was deployed", at), null;
    const run = this.runOf(call);
    if (!run) return null;
    const { proj } = call;
    const s = this.load(proj)!;
    const next = answered(s, run.sent!, call.says, r, run.touched ? at + this.byId.get(proj)!.debounceMs : null, this.nonce, at);
    this.save(proj, next, s.epoch);
    const held = !r.ok && r.why === "held";
    if (held && !run.again && stands(call.says, run.touched)) {
      run.again = true;
      return (run.sent = { ...call, nonce: next.nonce, was: next.held });
    }
    // Twice in a row: somebody else is at this row, or the bucket does not keep what it says.
    if (held && run.again) return this.failed(run.sent!, "the bucket had another row at each call", at), null;
    this.runs.delete(proj);
    // `map` runs again at once, but not each time: with a commit during every call that would never wait.
    if (held) this.refused.add(proj);
    return null;
  }

  /** The call had no answer, in a transaction. What the bucket has stays, as old as it is. */
  failed(call: ProjectionCall, error: string, at: number): void {
    const run = this.runOf(call);
    if (!run) return;
    this.runs.delete(call.proj);
    // That `map` failed is counted already, and at its next failure the bucket is told again.
    if (call.says === "failing") return;
    const s = this.load(call.proj)!;
    this.save(call.proj, this.failure(s, run, error, at), s.epoch);
  }

  private runOf(call: ProjectionCall): Run | undefined {
    const run = this.runs.get(call.proj);
    const sent = run?.sent;
    return sent && sent.nonce === call.nonce && sent.v === call.v && sent.was === call.was ? run : undefined;
  }

  /** Per projection: the build that this shard is done with (0: its row is still to be sent). The walk of a build asks this. */
  builds(): Map<string, number> {
    return new Map([...this.byId.keys()].map((id) => [id, this.load(id)?.done ?? 0]));
  }

  /** For `inspect()`: since when the row is due, why it was not sent, and whether the bucket knows that `map` fails. */
  lag(id: string): { due: number | null; attempts: number; error: string | null; failing: boolean } {
    const s = this.byId.has(id) ? this.load(id) : undefined;
    return { due: s?.due ?? null, attempts: s?.attempts ?? 0, error: s?.error ?? null, failing: s?.failing ?? false };
  }
}

// ------------------------------------------------------------------------------------------------ the bucket

/** How long the mark of a shard without a row stays: longer than any call can still be on its way. */
export const PROJECTION_GONE_MS = 3_600_000;
export const PROJECTION_PAGE = 100;
/** The most failing shards that a bucket counts for an answer. */
export const PROJECTION_FAILING_MAX = 1_000;
/** How the nonce of a forgotten shard's mark begins. A shard's own begins with a hex digit. */
const FORGOTTEN = "-";

export const PROJECTION_BUCKET_DDL: readonly string[] = [
  // `ix`: the projection's number in `_ember_gidx_indexes`, never given twice. `ord`: the keys of its rows in `_ember_proj_ord`, as
  // JSON pairs [field, hex]. `at`: when the bucket took the value. `gone`: when the shard was forgotten, or said that it is empty; the value is then
  // null. `failing`: 1, the shard's `map` fails and the value is of before; 2, it fails and there is no value (null).
  `CREATE TABLE IF NOT EXISTS _ember_proj (ix INTEGER NOT NULL, shard TEXT NOT NULL, nonce TEXT NOT NULL, v INTEGER NOT NULL, build INTEGER NOT NULL, version INTEGER NOT NULL,
    value TEXT NOT NULL, ord TEXT NOT NULL, at REAL NOT NULL, gone REAL, failing INTEGER NOT NULL, PRIMARY KEY (ix, shard)) WITHOUT ROWID`,
  // What a sweep and `complete` look for. Their columns change with a build, not with a value.
  "CREATE INDEX IF NOT EXISTS _ember_proj_build ON _ember_proj (ix, build)",
  "CREATE INDEX IF NOT EXISTS _ember_proj_version ON _ember_proj (ix, version)",
  // Only for a query that says `failing > 0` in these words: `failing = 2` alone reads every row of the projection.
  "CREATE INDEX IF NOT EXISTS _ember_proj_failing ON _ember_proj (ix, failing, build) WHERE failing > 0",
  "CREATE INDEX IF NOT EXISTS _ember_proj_gone ON _ember_proj (gone) WHERE gone IS NOT NULL",
  "CREATE TABLE IF NOT EXISTS _ember_proj_ord (ix INTEGER NOT NULL, f TEXT NOT NULL, key BLOB NOT NULL, shard TEXT NOT NULL, PRIMARY KEY (ix, f, key, shard)) WITHOUT ROWID",
  ...PROJECTION_FEED_DDL,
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

  /** For `global:main`, of the projections with a named target. */
  readonly feed = new ProjectionFeed((sql, ...p) => this.exec(sql, ...p), () => this.nonce(), () => this.owed());

  /** Rows read so far: what a call cost is known once it ran. */
  rowsRead = 0;

  private readonly exec = (sql: string, ...p: SqlValue[]): SqlRow[] => {
    const r = this.driver.exec(sql, ...p);
    this.rowsRead += r.rowsRead;
    return r.rows;
  };

  /**
   * A shard's call, in the caller's transaction, which has to commit whatever the answer is: one that is not taken can write
   * too (the bucket's own nonce, which the shard has to name next).
   */
  receive(m: ProjectionMessage, at: number): ProjectionReply {
    const known = this.registry.index(m.proj);
    if (known && m.build < known.since) return { ok: false, why: "old" };
    const row = known && this.exec("SELECT nonce, v, build, version, value, ord, gone, failing FROM _ember_proj WHERE ix = ? AND shard = ?", known.ix, m.shard)[0];
    // The highest build heard of, not the call's: a shard that was rolled back still counts.
    const { ix, inc, build } = this.registry.heard(m.proj, m.build, "");
    const held = row && { gone: row.gone !== null, failing: Number(row.failing), version: Number(row.version), build: Number(row.build), ord: JSON.parse(row.ord as string) as [string, string][] };
    let value = "null";
    let ord: [string, string][] = [];
    let { version } = m;
    let failing = 0;
    let taken = at;
    if (m.says === "value") {
      value = JSON.stringify(m.value);
      ord = Object.entries(m.order).map(([f, key]): [string, string] => [f, hex(key)]);
    } else if (m.says === "failing") {
      failing = 2;
      if (held && !held.gone && held.failing < 2) [value, ord, version, failing, taken] = [row!.value as string, held.ord, held.version, 1, NaN];
    }
    const same = !!held && (m.says === "none" ? held.gone : m.says === "failing" ? held.failing > 0 : !held.gone && !held.failing && row!.value === value);
    const verdict = judge(row && { nonce: row.nonce as string, v: Number(row.v), same, failing: held!.failing > 0 }, m, inc);
    if (verdict !== "take") return verdict;
    this.reorder(ix, m.shard, held?.ord ?? [], ord);
    const gone = m.says === "none" ? at : null;
    if (m.to) this.feed.follow(m.proj, at);
    // What a reader sees of the shard, before and after: a repeat, and a failure that leaves the row, are no news.
    const [before, after] = [!!held && held.build >= known!.ready && !held.gone && held.failing < 2, gone === null && failing < 2];
    if (before !== after || (after && (held!.version !== version || row!.value !== value))) this.feed.changed(m.proj, m.shard, at);
    if (Number.isNaN(taken)) this.exec("UPDATE _ember_proj SET nonce = ?, v = ?, build = ?, failing = ? WHERE ix = ? AND shard = ?", m.nonce, m.v, build, failing, ix, m.shard);
    // Naming a column of an index writes that index, also when the value is the same: the usual row is one write.
    else if (held && held.build === build && held.version === version && held.failing === failing && !held.gone && gone === null) this.exec("UPDATE _ember_proj SET nonce = ?, v = ?, value = ?, ord = ?, at = ? WHERE ix = ? AND shard = ?", m.nonce, m.v, value, JSON.stringify(ord), at, ix, m.shard);
    else this.exec("INSERT OR REPLACE INTO _ember_proj (ix, shard, nonce, v, build, version, value, ord, at, gone, failing) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", ix, m.shard, m.nonce, m.v, build, version, value, JSON.stringify(ord), at, gone, failing);
    if (gone !== null) this.owed();
    return { ok: true };
  }

  private reorder(ix: number, shard: string, from: ReadonlyArray<readonly [string, string]>, to: ReadonlyArray<readonly [string, string]>): void {
    const has = (l: typeof from, [f, key]: readonly [string, string]) => l.some((x) => x[0] === f && x[1] === key);
    for (const x of from) if (!has(to, x)) this.exec("DELETE FROM _ember_proj_ord WHERE ix = ? AND f = ? AND key = ? AND shard = ?", ix, x[0], hexToBytes(x[1]), shard);
    for (const x of to) if (!has(from, x)) this.exec("INSERT INTO _ember_proj_ord (ix, f, key, shard) VALUES (?, ?, ?, ?)", ix, x[0], hexToBytes(x[1]), shard);
  }

  /**
   * The rows of `shards`, all of this bucket. `complete`: a shard that is not in `rows` has none. False: a row may be
   * missing or left over (a build is running, the bucket lost its data), is another `version`'s, or is of a shard whose
   * `map` never gave one. `failing`: the shards whose `map` fails, also those with a value of before.
   */
  get(q: ProjectionAsk & { shards: readonly string[] }, at: number): { rows: ProjectionRead[]; complete: boolean; failing: number } {
    const heard = this.registry.index(q.proj);
    if (!heard) return { rows: [], complete: false, failing: 0 };
    // `+`: by the shards' names, never by the index of the builds, which has every row.
    const found = this.exec("SELECT shard, value, at, version, failing FROM _ember_proj WHERE ix = ? AND shard IN (SELECT value FROM json_each(?)) AND +build >= ? AND gone IS NULL ORDER BY shard", heard.ix, JSON.stringify(q.shards), heard.ready);
    const rows = found.filter((r) => Number(r.version) === q.version && Number(r.failing) < 2);
    return { rows: rows.map(readOf), complete: isComplete(heard, q, rows.length < found.length, at), failing: found.filter((r) => Number(r.failing) > 0).length };
  }

  /**
   * A page of every shard's row, by the value's field `order` (null: by the shard's name), after `after`. `complete` and
   * `failing` as in `get`, of the whole bucket (up to `PROJECTION_FAILING_MAX`). A row that changes between two pages can be on
   * both, or on none.
   */
  list(q: ProjectionAsk & { order: string | null; desc: boolean; after: ProjectionPlace | null; limit: number }, at: number): { rows: ProjectionListed[]; more: boolean; complete: boolean; failing: number } {
    const heard = this.registry.index(q.proj);
    if (!heard) return { rows: [], more: false, complete: false, failing: 0 };
    const limit = Math.max(1, Math.min(q.limit, PROJECTION_PAGE));
    const [op, dir] = q.desc ? ["<", "DESC"] : [">", "ASC"];
    // `+`: no index for these, or SQLite takes that of the versions, reads every row of this one and sorts them.
    const live = "+p.version = ? AND +p.build >= ? AND p.gone IS NULL AND p.failing < 2";
    const found =
      q.order === null
        ? this.exec(`SELECT p.shard, p.value, p.at, NULL AS key FROM _ember_proj p WHERE p.ix = ? ${q.after ? `AND p.shard ${op} ?` : ""} AND ${live} ORDER BY p.shard ${dir} LIMIT ?`, heard.ix, ...(q.after ? [q.after.shard] : []), q.version, heard.ready, limit + 1)
        : this.exec(
            `SELECT p.shard, p.value, p.at, o.key FROM _ember_proj_ord o JOIN _ember_proj p ON p.ix = o.ix AND p.shard = o.shard
              WHERE o.ix = ? AND o.f = ? ${q.after ? `AND (o.key, o.shard) ${op} (?, ?)` : ""} AND ${live} ORDER BY o.key ${dir}, o.shard ${dir} LIMIT ?`,
            heard.ix, q.order, ...(q.after ? [q.after.key!, q.after.shard] : []), q.version, heard.ready, limit + 1,
          );
    const ready = isComplete(heard, q, false, at);
    const failing = [1, 2].reduce((n, f) => n + Number(this.exec("SELECT COUNT(*) AS n FROM (SELECT 1 FROM _ember_proj WHERE ix = ? AND failing > 0 AND failing = ? AND build >= ? LIMIT ?)", heard.ix, f, heard.ready, PROJECTION_FAILING_MAX - n)[0]!.n), 0);
    return { rows: found.slice(0, limit).map((r) => ({ ...readOf(r), key: r.key === null ? null : new Uint8Array(r.key as Uint8Array) })), more: found.length > limit, complete: ready && !this.without(heard, q.version, 1).length, failing };
  }

  /**
   * Up to `limit` of the shards that count and have no row for a reader of `version`: `map` never gave one, or the row is of
   * another version, which a shard keeps while its `map` fails. With one of them no `list` is complete.
   */
  private without({ ix, ready }: { ix: number; ready: number }, version: number, limit: number): string[] {
    const out = new Set<string>();
    // Ranges, each at its first rows: those of `version` are not read for it.
    for (const other of ["version < ? AND gone IS NULL", "version > ? AND gone IS NULL", "failing > 0 AND failing = 2"])
      if (out.size < limit) for (const r of this.exec(`SELECT shard FROM _ember_proj WHERE ix = ? AND ${other} AND build >= ? LIMIT ?`, ix, ...(other.includes("?") ? [version] : []), ready, limit)) out.add(r.shard as string);
    return [...out].slice(0, limit);
  }

  /**
   * For the operator, up to `limit` of each. `without`: what keeps every `list` of `version` from being complete (`without`).
   * `failing`: shards whose `map` fails and that keep a row of `version`. The errors are in the shards (`lag`).
   */
  standing(proj: string, version: number, limit: number): { without: string[]; failing: string[] } {
    const heard = this.registry.index(proj);
    if (!heard) return { without: [], failing: [] };
    // `+`: only the shards that fail are read, not every row of the version.
    const kept = this.exec("SELECT shard FROM _ember_proj WHERE ix = ? AND failing > 0 AND failing = 1 AND build >= ? AND +version = ? LIMIT ?", heard.ix, heard.ready, version, limit);
    return { without: this.without(heard, version, limit), failing: kept.map((r) => r.shard as string) };
  }

  /** What `global:main` asks of a projection with a named target (docs/design/projections.md §2.1). It writes: the caller opens the transaction. */
  hop(q: ProjectionHopAsk, at: number): HopAnswer<ProjectionHopRow> {
    const heard = this.registry.index(q.proj);
    // `+` as in `list`.
    const live = "+version = ? AND +build >= ? AND gone IS NULL AND failing < 2";
    const rows = (sql: string, ...p: SqlValue[]) => (heard ? this.exec(`SELECT shard, value FROM _ember_proj WHERE ix = ? AND ${live} AND ${sql}`, heard.ix, q.version, heard.ready, ...p) : []);
    return this.feed.answer(q, (of) => ("names" in of ? rows("shard IN (SELECT value FROM json_each(?)) ORDER BY shard", JSON.stringify(of.names)) : rows("shard > ? ORDER BY shard LIMIT ?", of.after, of.limit)).map((r) => ({ shard: r.shard as string, value: JSON.parse(r.value as string) as JSONValue })), at);
  }

  /** The row of `shard` in the projection with this number went. */
  private went(ix: number, shard: string, at: number): void {
    const id = this.exec("SELECT index_id FROM _ember_gidx_indexes WHERE ix = ?", ix)[0]?.index_id;
    if (typeof id === "string") this.feed.changed(id, shard, at);
  }

  /**
   * The shard's tenant was deleted: its rows go at once, since they are in clear. A mark stays in the place of each, and for
   * every other projection that the bucket knows, so that a call that was on its way does not bring a row back. A shard that
   * goes on after this sends its row again with its next change, and one whose tables are empty has none. Whether the bucket had it (`knows`).
   */
  forget(shard: string, at: number): boolean {
    const knew = this.knows(shard);
    // A projection's builds are announced without a secret (`check`): that is how the bucket tells them from the indexes.
    const known = new Set([...this.numbers(), ...this.exec("SELECT ix FROM _ember_gidx_indexes WHERE index_id IS NOT NULL AND secret = ''").map((r) => Number(r.ix))]);
    for (const ix of known) {
      const row = this.exec("SELECT ord, gone FROM _ember_proj WHERE ix = ? AND shard = ?", ix, shard)[0];
      if (row && (row.gone ?? null) !== null) {
        // The mark of an empty shard is under that shard's own nonce, which its late calls name.
        this.exec("UPDATE _ember_proj SET nonce = ?, gone = ? WHERE ix = ? AND shard = ?", FORGOTTEN + this.nonce(), at, ix, shard);
        continue;
      }
      if (row) {
        this.reorder(ix, shard, JSON.parse(row.ord as string) as [string, string][], []);
        this.went(ix, shard, at);
      }
      this.exec("INSERT OR REPLACE INTO _ember_proj (ix, shard, nonce, v, build, version, value, ord, at, gone, failing) VALUES (?, ?, ?, 0, 0, 0, 'null', '[]', ?, ?, 0)", ix, shard, FORGOTTEN + this.nonce(), at, at);
    }
    this.owed();
    return knew;
  }

  /** Whether a projection has something of `shard`: a value, or that its `map` fails. The mark of an empty shard, or of one that was forgotten, goes by itself. */
  knows(shard: string): boolean {
    return this.numbers().some((ix) => this.exec("SELECT 1 AS x FROM _ember_proj WHERE ix = ? AND shard = ? AND gone IS NULL", ix, shard).length > 0);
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
      const rows = heard ? this.exec("SELECT ix, shard, ord, 1 AS void FROM _ember_proj WHERE ix = ? AND build < ? AND gone IS NULL LIMIT ?", ix, heard.ready!, limit) : this.exec("SELECT ix, shard, ord FROM _ember_proj WHERE ix = ? LIMIT ?", ix, limit);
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
      if (r.void) this.went(Number(r.ix), r.shard as string, at);
    }
    return this.nextAt(at);
  }
}

const readOf = (r: SqlRow): ProjectionRead => ({ shard: r.shard as string, value: JSON.parse(r.value as string) as JSONValue, at: Number(r.at) });
