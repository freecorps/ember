// The shard's side of projections in the runtime (docs/design/projections.md §2, #249): when `map` runs and its rows are sent
// to their index bucket. What is due, what a value stands for and what an answer means is `ProjectionSource` (server
// `projection-state.ts`). All of it happens in alarm turns: a commit only leaves a mark, and the alarm for it.

import { DIR_PROTOCOL, partitionOf, ProjectionSource, shardKindOf, type DirLayoutRecord, type ProjectionCall, type ProjectionDefinition, type ProjectionReply, type ProjectionValue } from "@freecorps/ember-server";
import { withTimeout } from "./directory-merge.ts";
import type { DirAnswer } from "./directory.ts";
import { DUE_IMPORT_HOLD_MS } from "./due.ts";
import type { ProjectionReceiveArgs } from "./index-bucket.ts";
import { backoffMs, buildsOf, Pause } from "./index-sender.ts";
import type { DoSqlDriver } from "./sql-driver.ts";

export const PROJECTION_SENDER = {
  timeoutMs: 10_000,
  /** How long an alarm turn waits for its run, so that a run which ends in it needs no alarm behind it. */
  waitMs: 1_000,
  /** The alarm behind a run that goes on after its turn. */
  fallbackMs: 30_000,
  /** Turns of one run, each a request or two. Then the next alarm goes on. */
  calls: 8,
};

/** Meta: the shard has the table of the marks. */
const NOTED = "projections";
/** Meta: until when an import that is under way holds them (`holdForImport`). */
const IMPORT = "projections_import_until";

export type ProjectionSenderHost = {
  driver: DoSqlDriver;
  env: object;
  /** The app's, of every kind of shard. */
  projections: readonly ProjectionDefinition[];
  /** The shard's name, also while it may not send. Null: it has none yet. */
  name(): string | null;
  /** The shard's name while it may send (`IndexSenderHost.sendsAs`). */
  sendsAs(): string | null;
  version(): number;
  epoch(): string;
  /** The layout, once this shard knows that it is open (`IndexSenderHost.layout`). */
  layout(): DirLayoutRecord | null;
  getMeta(k: string): string | null;
  setMeta(k: string, v: string): void;
  deleteMeta(k: string): void;
  armedAt(): number | null;
  arm(): void;
  /** What the turn wrote is on disk once it resolves. */
  sync(): Promise<void>;
  /** `map` over the committed state. */
  run(p: ProjectionDefinition): ProjectionValue;
  send(b: number, a: ProjectionReceiveArgs): Promise<DirAnswer<{ replies: ProjectionReply[] }>>;
  keepAlive(p: Promise<unknown>): void;
};

/**
 * A projection in `inspect()`. `rows`: a table of `from` is not empty here. `due`: when the row is sent next (null: nothing changed since).
 * `attempts`, `lastError`: `map`, or its call, failed so often in a row. `failing`: the bucket knows that `map` fails.
 * `importUntil`: an import is under way, and nothing is sent before its end or this time.
 */
export type ProjectionInspection = { projection: string; version: number; rows: boolean; build: number; target: number; due: number | null; attempts: number; lastError: string | null; failing: boolean; importUntil?: number };

export class ProjectionSender {
  /** Those of this shard's kind, by id. */
  private readonly own: ReadonlyMap<string, ProjectionDefinition>;
  private readonly source: ProjectionSource;
  private readonly builds: ReadonlyMap<string, number>;
  private layoutMemo: DirLayoutRecord | null = null;
  private running: Promise<void> | null = null;
  private fallback = 0;
  /** An alarm turn waits for the run: it arms, not the run's end. */
  private inTurn = false;
  /** `IMPORT`, once it was read. */
  private importUntil: number | null | undefined;
  /** The last commit left a mark. */
  private marked = false;
  /** Something threw that is not `map`: a table that cannot be read or written. */
  private readonly pause = new Pause();

  constructor(private readonly host: ProjectionSenderHost) {
    const name = host.name();
    this.own = new Map(host.projections.filter((p) => name !== null && p.manifest.shard === shardKindOf(name)).map((p) => [p.manifest.id, p]));
    const builds = (this.builds = buildsOf(host.env));
    this.source = new ProjectionSource(host.driver, {
      projections: [...this.own.values()].map((p) => p.manifest),
      buildOf: (id) => builds.get(id) ?? 0,
      backoffMs,
      empty: (t) => !host.driver.exec(`SELECT 1 AS x FROM "${t}" LIMIT 1`).rows.length,
    });
  }

  /** The app has projections of this kind of shard. */
  get active(): boolean {
    return this.own.size > 0;
  }

  private get layout(): DirLayoutRecord | null {
    return (this.layoutMemo ??= this.host.layout());
  }

  // ---- history

  /** This version has projections for the shard, or one before it had: then its marks have to be told that commits went by. */
  private get concerned(): boolean {
    return this.active || this.host.getMeta(NOTED) !== null;
  }
  private note(): void {
    if (this.host.getMeta(NOTED) === null) this.host.setMeta(NOTED, "1");
  }

  /** At every boot of a shard that has its name, and when it gets it, before a commit. */
  boot(): void {
    if (!this.concerned) return;
    this.host.driver.transaction(() => {
      this.note();
      this.source.open(this.host.epoch(), Date.now());
    });
  }

  /** In the transaction that changed the tables without a commit: a migration (null: any may be another), or an import's end. */
  rewritten(tables: ReadonlySet<string> | null): void {
    if (this.active) this.source.rewritten(tables, Date.now());
  }

  /**
   * At every call of an import: no `map` runs until its end, or 15 minutes after its last call. Its batches write rows and
   * not the aggregates, which `importFinish` builds again: until then `map` would get a wrong number and no error.
   */
  holdForImport(): void {
    if (this.active) this.host.setMeta(IMPORT, String((this.importUntil = Date.now() + DUE_IMPORT_HOLD_MS)));
  }

  /** In the transaction of an import's end. */
  releaseImport(): void {
    if (this.importHold === null) return;
    this.host.deleteMeta(IMPORT);
    this.importUntil = null;
  }

  private get importHold(): number | null {
    if (this.importUntil === undefined) this.importUntil = ((v) => (v === null ? null : Number(v)))(this.host.getMeta(IMPORT));
    return this.importUntil;
  }

  /** When something is to run (null: never), whatever the shard may send. */
  private dueAt(): number | null {
    const at = this.source.nextAt();
    return at === null ? null : Math.max(at, this.importHold ?? 0);
  }

  /** The shard may run `map` and send. */
  private get free(): boolean {
    return this.host.sendsAs() !== null && (this.importHold ?? 0) <= Date.now();
  }

  /** A transaction, or a part of one, rolled back: the marks it made are gone (`DoSqlDriver.onRollback`). */
  rolledBack(): void {
    this.source.rolledBack();
    this.importUntil = undefined;
  }

  /** In the transaction of a restore's end. */
  restored(epoch: string): void {
    this.importUntil = undefined;
    if (!this.concerned) return;
    this.note();
    this.source.broken(epoch, Date.now());
  }

  /** In the transaction of an import's step. */
  carry(from: string, to: string): void {
    if (this.concerned) this.source.carry(from, to);
  }

  covers(table: string): boolean {
    for (const p of this.own.values()) if (p.manifest.from.includes(table)) return true;
    return false;
  }

  /** In the transaction of a commit. */
  onChanges(changes: ReadonlyArray<{ table: string }>, now: number): void {
    this.marked = this.active && this.source.touched(new Set(changes.map((c) => c.table)), now);
  }

  /** The commit left a mark, and no alarm is due by the end of its window. */
  get needsArm(): boolean {
    const due = this.marked ? this.dueAt() : null;
    if (due === null) return false;
    const at = this.host.armedAt();
    return at === null || at > due;
  }

  // ---- the alarm

  /** Something is due, and the shard does not know of an open layout: it has to ask (`openIndexes`). */
  get mustOpen(): boolean {
    return this.active && !this.layout && this.source.nextAt() !== null;
  }

  // ---- what the operator and the walk see

  /** Per projection's id: the build this shard is done with (0: its row is still to be sent). One of another kind of shard has none here. The walk of a build asks this. */
  done(): Record<string, number> {
    const own = this.concerned ? this.source.builds() : new Map<string, number>();
    return Object.fromEntries(this.host.projections.map(({ manifest: { id } }) => [id, (this.own.has(id) ? own.get(id) : this.builds.get(id)) ?? 0]));
  }

  inspect(): ProjectionInspection[] {
    if (!this.active) return [];
    const done = this.source.builds();
    const until = this.importHold;
    const held = until !== null && until > Date.now() ? { importUntil: until } : {};
    return [...this.own.values()].map(({ name, manifest: p }) => {
      const { due, attempts, error, failing } = this.source.lag(p.id);
      return { projection: name, version: p.version, rows: !this.source.isEmpty(p), build: done.get(p.id) ?? 0, target: this.builds.get(p.id) ?? 0, due, attempts, lastError: error, failing, ...held };
    });
  }

  // ---- when it runs

  /** `armAlarm`'s candidate. None while the shard may not send: whoever ends that arms. */
  nextAt(now: number): number | null {
    if (!this.active || this.host.sendsAs() === null || !this.layout) return null;
    if (this.running) return this.fallback > now ? this.fallback : (this.fallback = now + PROJECTION_SENDER.fallbackMs);
    const at = this.dueAt();
    return at === null ? null : Math.max(at, this.pause.until);
  }

  /**
   * In an alarm turn, before it arms. `retry`: the turn before this one was killed, maybe by a `map`. It runs none then: the
   * platform drops an alarm that fails 7 times in a row, so every second turn has to end well.
   */
  async turn(retry: boolean): Promise<void> {
    if (retry || this.running) return;
    const at = this.nextAt(Date.now());
    if (at === null || at > Date.now()) return;
    this.fallback = Date.now() + PROJECTION_SENDER.fallbackMs;
    this.running = this.run()
      .then(
        () => this.pause.went(),
        (e: unknown) => {
          // A run that `begin` allowed may have nobody left who ends it.
          this.source.forgetRuns();
          this.pause.threw();
          console.error("ember: the projections' rows could not be sent", e);
        },
      )
      .then(() => {
        this.running = null;
        if (this.inTurn) return;
        const next = this.nextAt(Date.now());
        const armed = this.host.armedAt();
        if (next !== null && (armed === null || armed > next)) this.host.arm();
      });
    this.host.keepAlive(this.running);
    this.inTurn = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.running, new Promise<void>((r) => (timer = setTimeout(r, PROJECTION_SENDER.waitMs)))]);
    if (timer !== undefined) clearTimeout(timer);
    this.inTurn = false;
  }

  private async run(): Promise<void> {
    for (let i = 0; i < PROJECTION_SENDER.calls; i++) {
      const due = this.begin();
      if (!due.length) return;
      // Before `map` runs, which may end the isolate: that it is tried, and what this turn wrote before.
      await this.host.sync();
      const calls: ProjectionCall[] = [];
      for (const id of due) {
        const call = this.map(id);
        if (call) calls.push(call);
        // Other requests go between two of them.
        await new Promise((r) => setTimeout(r, 0));
      }
      // What was `held` goes out once more, at once.
      for (let next: ProjectionCall[] | null = calls; next.length; ) if (!(next = await this.deliver(next))) return;
    }
  }

  /** What is due now, up to the first one that may have ended an isolate: it goes last, and the next time first and alone. */
  private begin(): string[] {
    if (!this.free) return [];
    // The hold of an import that nobody ended.
    this.releaseImport();
    const ids: string[] = [];
    for (;;) {
      const next = this.host.driver.transaction(() => this.source.begin(Date.now()));
      if (!next) return ids;
      ids.push(next.id);
      if (next.sync) return ids;
    }
  }

  private map(id: string): ProjectionCall | null {
    // An import may have begun since `begin`.
    if (!this.free) return this.source.forgetRuns(), null;
    const p = this.own.get(id)!;
    return this.host.driver.transaction(() =>
      this.source.call(id, this.host.version(), Date.now(), () => {
        try {
          return this.host.run(p);
        } catch (e) {
          console.error(`ember: projection ${p.name}: map failed in ${this.host.name()}: ${e instanceof Error ? e.message : String(e)}`);
          throw e;
        }
      }),
    );
  }

  /** One request, and its answers: the calls to send next. Null: the shard may not send any more. What it wrote before goes to disk first (the output gate). */
  private async deliver(calls: ProjectionCall[]): Promise<ProjectionCall[] | null> {
    if (this.host.sendsAs() === null) return this.source.forgetRuns(), null;
    const { n, incarnation } = this.layout!;
    const shard = this.host.name()!;
    const b = partitionOf(shard, n);
    let out: { replies: ProjectionReply[] } | { error: string };
    try {
      const r = await withTimeout(this.host.send(b, { b, p: DIR_PROTOCOL, n, incarnation, shard, calls }), PROJECTION_SENDER.timeoutMs, `index bucket ${b}`);
      out = r.ok ? r : { error: `${r.code}: ${r.message}` };
    } catch (e) {
      out = { error: `Unavailable: ${e instanceof Error ? e.message : String(e)}` };
    }
    // Refused, or being restored, since: the tables are not this instance's to write.
    if (this.host.sendsAs() === null) return this.source.forgetRuns(), null;
    const now = Date.now();
    return this.host.driver.transaction(() =>
      calls.flatMap((c, i) => {
        const next = "error" in out ? this.source.failed(c, out.error, now) : this.source.answer(c, out.replies[i]!, now);
        return next ? [next] : [];
      }),
    );
  }
}
