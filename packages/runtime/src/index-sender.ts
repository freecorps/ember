// The shard's side of global indexes in the runtime (docs/design/routing.md §3.3, §3.6, #248): when the pairs a commit left
// are sent to the index buckets, how many at once, the wait after a failure, and the alarm behind it all. What is sent
// and what an answer means is `GidxSource` (server `gidx.ts`).

import { DIR_PROTOCOL, GidxSource, gidxDigests, globalIndexesOf, type DirLayoutRecord, type GidxCall, type GidxMessage, type GidxReply, type RowChange, type SchemaManifest } from "@freecorps/ember-server";
import type { DirAnswer } from "./directory.ts";
import type { GidxReceiveArgs } from "./index-bucket.ts";
import type { DoSqlDriver } from "./sql-driver.ts";

export const INDEX_SENDER = {
  /** Lanes with a call under way. Each call holds up to 1 MiB of keys. */
  lanes: 8,
  /** And beside them, of lanes whose last call got no answer: a bucket that hangs holds a slot for `timeoutMs`, and must not keep one from the others. */
  hung: 2,
  /** Of `lanes`, those that lanes which a bucket refused cannot take: 50 of them with slow answers must not keep out one that is well. */
  fresh: 2,
  /** Between two calls of a lane, so that a burst of commits is one batch. */
  paceMs: 200,
  /** The alarm behind a drain that runs in memory. */
  fallbackMs: 30_000,
  timeoutMs: 10_000,
  /** The longest wait of a lane between two calls that failed (`backoffMs`; the wait that a bucket asks for is 2 s at most). */
  retryMs: 60_000,
  /** One run: then the alarm goes on, in an invocation of its own (the platform's limit is 1,000 calls in one). */
  runCalls: 400,
  runMs: 20_000,
};

/** After `attempts` failures in a row: 1 s doubled each time up to 60 s, less up to a fifth. */
export const backoffMs = (attempts: number): number => Math.min(INDEX_SENDER.retryMs, 1000 * 2 ** Math.min(attempts - 1, 6)) * (1 - Math.random() / 5);

const REFUSED = {
  old: "old: this version's build is from before the index was removed",
  secret: "secret: EMBER_DIRECTORY_SECRET is not the one this build began with. Put it back, or deploy: that builds the index again",
};

/** Meta: what the buckets have of this shard stopped being true while it knew of no open layout. Every one hears of it once it does (§3.6). */
const BROKEN = "gidx_broken";

/** What threw, and the wait until it is tried again: in memory, since nothing may be writable. */
export class Pause {
  private times = 0;
  until = 0;
  threw(): void {
    this.until = Date.now() + backoffMs(++this.times);
  }
  went(): void {
    this.times = this.until = 0;
  }
}

/** `refused`: how many of the calls are of lanes that a bucket refused before. */
type Group = { calls: GidxCall[]; hung: boolean; refused: number };
type Env = { EMBER_GIDX?: unknown; EMBER_DIRECTORY_SECRET?: unknown };
type Digests = Awaited<ReturnType<typeof gidxDigests>>;

/** `EMBER_GIDX`, set by the deploy: `{ "<index id>": build }`. An index it does not name is held back (§3.7). */
export function buildsOf(env: object): ReadonlyMap<string, number> {
  const raw = (env as Env).EMBER_GIDX;
  if (typeof raw !== "string" || !raw) return new Map();
  try {
    return new Map(Object.entries(JSON.parse(raw) as Record<string, unknown>).filter((x): x is [string, number] => Number.isSafeInteger(x[1]) && (x[1] as number) > 0));
  } catch {
    console.error("ember: EMBER_GIDX is not valid JSON: every global index is held back until the next deploy");
    return new Map();
  }
}

export function directorySecretOf(env: object): string | null {
  const s = (env as Env).EMBER_DIRECTORY_SECRET;
  return typeof s === "string" && s ? s : null;
}

let digests: { secret: string; of: Digests } | undefined;
/**
 * The isolate's imported key: every shard of it has the same secret. Kept once it is there, never its promise: that is
 * the shard's that asked, and would never settle for the others if that one is reset meanwhile.
 */
export async function digestsOf(secret: string): Promise<Digests> {
  if (digests?.secret === secret) return digests.of;
  const of = await gidxDigests(secret);
  digests = { secret, of };
  return of;
}

export type IndexSenderHost = {
  driver: DoSqlDriver;
  manifest: SchemaManifest;
  env: object;
  /** The shard's name while it may send: null when it has none yet, is refused, or is being restored. */
  sendsAs(): string | null;
  version(): number;
  epoch(): string;
  /**
   * The layout, once this shard knows that it is open: an index bucket keeps the first one it is written under for good,
   * and one that is not open can still be taken back (§3.2). Null until then: the shard keeps and sends nothing.
   */
  layout(): DirLayoutRecord | null;
  getMeta(k: string): string | null;
  setMeta(k: string, v: string): void;
  deleteMeta(k: string): void;
  /** When the alarm that is set fires. */
  armedAt(): number | null;
  /** The next alarm from every table (`armAlarm`). */
  arm(): void;
  send(b: number, a: GidxReceiveArgs): Promise<DirAnswer<{ replies: GidxReply[] }>>;
  keepAlive(p: Promise<unknown>): void;
};

/** An index in `inspect()`. `rows`: its table is not empty here. `waiting`: pairs not yet delivered; `since`: since when the oldest waits. */
export type IndexInspection = { index: string; rows: boolean; build: number; target: number; waiting: number; since: number | null; failing: number; lastError: string | null };

export class IndexSender {
  private readonly source: GidxSource | null;
  private readonly builds: ReadonlyMap<string, number>;
  private readonly secret: string | null;
  /** The run now going, and what wakes it while it waits. */
  private running: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  /** A commit left pairs in this turn: a run starts as it ends. */
  private kicked = false;
  /** The alarm turn under way: the calls of the runs it started, which are of its own invocation, and what starts the next one. */
  private turn: { calls: number; timer?: ReturnType<typeof setTimeout> } | null = null;
  /** Lanes with a call under way (`hung`: whose last one got no answer; `refused`: those of `well` whose last one was refused), and when each lane's last one left. */
  private readonly busy = { well: 0, hung: 0, refused: 0 };
  private readonly left = new Map<string, number>();
  /** The alarm behind the runs. It stays until it fires, also when nothing waits any more: so commits write one alarm in 30 s, not one each. */
  private fallback = 0;
  /** The run, and the steps of a resend alone: a row that cannot be read there must not stop the pairs of the commits. */
  private readonly pauses = { run: new Pause(), step: new Pause() };
  private toldNoSecret = false;
  /** Who waits for the buckets to hear of a broken history. */
  private readonly onOpened: Array<() => void> = [];

  constructor(private readonly host: IndexSenderHost) {
    const layout = host.layout();
    this.builds = buildsOf(host.env);
    this.secret = directorySecretOf(host.env);
    // Without an open layout there is nobody to tell. What was not recorded until then the first state owes (`boot`).
    this.source = layout && new GidxSource(host.driver, { manifest: host.manifest, buckets: layout.n, buildOf: (i) => (this.secret ? (this.builds.get(i) ?? 0) : 0) });
  }

  /** The schema has a global index, and the environment has buckets for it. */
  get active(): boolean {
    return !!this.source?.indexes.length;
  }

  /** Without the directory secret nothing can be sent: a bucket knows a key only by its digest. */
  get unkeyed(): boolean {
    return this.active && !this.secret;
  }

  /** The schema has a global index, and this shard does not know of an open layout yet. */
  get closed(): boolean {
    return !this.source && globalIndexesOf(this.host.manifest).length > 0;
  }

  /** Closed, and what some bucket has of this shard may be wrong. */
  get mustOpen(): boolean {
    return this.closed && this.host.getMeta(BROKEN) !== null;
  }

  covers(table: string): boolean {
    return this.active && this.source!.indexes.some((i) => i.table === table);
  }

  // ---- history (§3.6, §3.7)

  /**
   * At every boot, once the epoch is known. `migrated`: the schema may be another one, and the tables may have been
   * rewritten. An index is new here when it has no state: one that was removed and is back has a higher build, which
   * owes a resend by itself.
   */
  boot(migrated: boolean): void {
    const s = this.source;
    // It had sent, and what it commits now is recorded nowhere.
    if (this.closed && this.host.getMeta(BROKEN) === null && this.host.driver.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_ember_gidx_state'").rows.length) this.host.setMeta(BROKEN, "1");
    if (!s || !(this.active || migrated)) return;
    this.write(() => {
      if (!s.current) s.migrated([], this.host.epoch());
      s.checkEpoch(this.host.epoch());
      if (this.active && this.host.getMeta(BROKEN) !== null) {
        s.broken(this.host.epoch());
        this.host.deleteMeta(BROKEN);
      }
    });
  }

  /** In the transaction of a restore's end. */
  restored(epoch: string): void {
    if (this.active) this.source!.broken(epoch);
    else if (this.closed) this.host.setMeta(BROKEN, "1");
  }

  /** In the transaction of an import's step, which gives the engine another epoch. */
  carry(from: string, to: string): void {
    this.source?.carry(from, to);
  }

  /** The tables may be in another format: in a migration's transaction, and after an import converted them. */
  rewritten(): void {
    if (this.active) this.write(() => this.source!.rewind());
  }

  rolledBack(): void {
    this.source?.rolledBack();
  }

  // ---- the commit

  /** In the transaction of the write that becomes version `ver`. Whether it touched a key; a run then starts as this turn ends. */
  onChanges(changes: readonly RowChange[], ver: number, now: number): boolean {
    if (!this.active || !this.source!.enqueue(changes, ver, now)) return false;
    if (this.kicked) return true;
    this.kicked = true;
    queueMicrotask(() => {
      const arm = this.needsArm;
      this.kick();
      this.kicked = false;
      if (arm) this.host.arm();
    });
    return true;
  }

  /** A commit left pairs, and no alarm is due soon enough to take over from a run that dies (§3.3). */
  get needsArm(): boolean {
    if (!this.kicked) return false;
    const at = this.host.armedAt();
    return at === null || at > Date.now() + INDEX_SENDER.fallbackMs;
  }

  // ---- the alarm

  /**
   * `armAlarm`'s candidate: behind a run, else when the first lane may go. None while the shard may not send: an alarm would
   * find nothing to do and be due again at once. Whoever ends that arms.
   */
  nextAt(now: number): number | null {
    if (!this.active || !this.secret || this.host.sendsAs() === null) return null;
    const at = this.running ? null : this.dueAt(now);
    // `kicked` alone starts no run: what waits may be of lanes that wait after a failure, and then the alarm is theirs.
    if (this.running || (this.kicked && at !== null && at <= now)) return this.fallback > now ? this.fallback : (this.fallback = now + INDEX_SENDER.fallbackMs);
    return at ?? (this.fallback > now ? this.fallback : null);
  }

  /** When a run has something to do, or null. */
  private dueAt(now: number): number | null {
    const { run, step } = this.pauses;
    const at = this.source!.work(1).map((w) => w.nextAt);
    if (this.source!.owesStep()) at.push(step.until);
    return at.length ? Math.max(now, run.until, Math.min(...at)) : null;
  }

  /**
   * The alarm turn begins. It may take minutes, since actions can run in it, and the platform runs no other alarm meanwhile:
   * what is due is sent now, and what becomes due during it then.
   */
  beginTurn(): void {
    this.turn = { calls: 0 };
    this.watch(0);
  }

  /** It ends, and what is due goes on: in this invocation, or in the next one if this one's calls are spent. */
  endTurn(): void {
    const t = this.turn;
    if (t?.timer !== undefined) clearTimeout(t.timer);
    this.turn = null;
    this.kick(t ?? undefined);
  }

  /** In an alarm turn: starts the run that is due, or the timer for it, after `least` ms. No timer when nothing waits. */
  private watch(least: number): void {
    const t = this.turn;
    if (!t) return;
    if (t.timer !== undefined) clearTimeout(t.timer);
    if (this.running || t.calls >= INDEX_SENDER.runCalls || !this.active || !this.secret || this.host.sendsAs() === null) return;
    const now = Date.now();
    const at = this.dueAt(now);
    if (at === null) return;
    const ms = Math.max(least, at - now);
    if (!ms) return this.kick(t);
    t.timer = setTimeout(() => {
      try {
        this.watch(0);
      } catch (e) {
        console.error("ember: the delivery to the index buckets could not begin", e);
      }
    }, ms);
  }

  // ---- the run (§3.3 steps 2 to 5)

  /**
   * Starts a run, or wakes the one that is going. `turn`: the alarm turn that starts it. What it cannot send is the alarm's. Without anything to do now it starts
   * none: every alarm turn asks, and the alarm behind a run would wake an idle shard for ever.
   */
  kick(turn?: { calls: number }): void {
    this.wake?.();
    if (this.running || !this.active || !this.canSend() || (turn && turn.calls >= INDEX_SENDER.runCalls)) return;
    const now = Date.now();
    if ((this.dueAt(now) ?? Infinity) > now) return;
    // Assigned before it starts: an arm in its first step has to see it.
    this.running = Promise.resolve()
      .then(() => this.loop(turn ?? { calls: 0 }))
      .then(
        () => this.pauses.run.went(),
        (e: unknown) => {
          this.pauses.run.threw();
          console.error("ember: the delivery to the index buckets stopped", e);
        },
      )
      .then(() => {
        this.running = null;
        this.tellOpened(true);
        const now = Date.now();
        const at = this.host.sendsAs() === null ? null : this.dueAt(now);
        const armed = this.host.armedAt();
        if (at !== null && (armed === null || armed > at)) this.host.arm();
        this.watch(INDEX_SENDER.paceMs);
      });
    this.host.keepAlive(this.running);
  }

  private canSend(): boolean {
    if (this.host.sendsAs() === null) return false;
    if (!this.secret && !this.toldNoSecret) console.error("ember: EMBER_DIRECTORY_SECRET is not set: the changes of global indexes wait in this shard, and no lookup is answered");
    this.toldNoSecret = !this.secret;
    return !!this.secret;
  }

  /** Until every bucket has heard that this shard's history broke, or `ms` passed: then the alarm goes on with it. */
  async opened(ms: number): Promise<void> {
    if (!this.active || !this.source!.unopened()) return;
    this.kick();
    if (!this.running) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([new Promise<void>((r) => this.onOpened.push(r)), new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
    if (timer !== undefined) clearTimeout(timer);
  }

  private tellOpened(over: boolean): void {
    if (this.onOpened.length && (over || !this.source!.unopened())) for (const tell of this.onOpened.splice(0)) tell();
  }

  /** `spent`: the calls of its invocation, which the runs of one alarm turn share. */
  private async loop(spent: { calls: number }): Promise<void> {
    const until = Date.now() + INDEX_SENDER.runMs;
    const active = new Set<Promise<void>>();
    for (;;) {
      const over = spent.calls >= INDEX_SENDER.runCalls || Date.now() >= until || this.host.sendsAs() === null;
      this.tellOpened(false);
      const { groups, wait, step } = over ? { groups: [], wait: null, step: false } : this.next(until - Date.now() >= INDEX_SENDER.timeoutMs);
      for (const { b, ...group } of groups) {
        spent.calls++;
        const p = this.deliver(b, group).finally(() => active.delete(p));
        // It is seen below, unless what comes before throws, too.
        p.catch(() => {});
        active.add(p);
      }
      // A page of a resend was read: mutations go first.
      if (step) {
        await new Promise((r) => setTimeout(r, 0));
        continue;
      }
      if (!active.size && wait === null) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        ...active,
        new Promise<void>((r) => {
          this.wake = r;
          if (wait !== null) timer = setTimeout(r, wait);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      this.wake = null;
    }
  }

  /**
   * The calls that may leave now, by bucket. `wait`: ms until a lane that only waits for its pace. `step`: a part of the
   * resend was done, so there may be more. `hung`: whether lanes that got no answer may go. Not in the end of a run, which
   * would wait for one that hangs and start nothing else meanwhile; the next run begins with them.
   */
  private next(hung: boolean): { groups: Array<Group & { b: number }>; wait: number | null; step: boolean } {
    const s = this.source!;
    const now = Date.now();
    const groups = new Map<string, Group & { b: number }>();
    let wait: number | null = null;
    const room = { well: INDEX_SENDER.lanes - this.busy.well, hung: hung ? INDEX_SENDER.hung - this.busy.hung : 0 };
    let refused = INDEX_SENDER.lanes - INDEX_SENDER.fresh - this.busy.refused;
    for (const [k, at] of this.left) if (at + INDEX_SENDER.paceMs <= now) this.left.delete(k);
    try {
      for (const w of s.work(room.well && room.well + this.left.size, room.hung && room.hung + this.left.size)) {
        const kind = w.hung ? "hung" : "well";
        const again = kind === "well" && w.nextAt > 0;
        if (w.nextAt > now || !room[kind] || (again && refused <= 0)) continue;
        const lane = `${w.index}/${w.b}`;
        const paced = this.left.get(lane);
        if (paced !== undefined) {
          wait = Math.min(wait ?? Infinity, paced + INDEX_SENDER.paceMs - now);
          continue;
        }
        const call = s.call(w.index, w.b, this.host.version());
        if (!call) continue;
        room[kind]--;
        if (again) refused--;
        this.left.set(lane, now);
        const group = groups.get(`${kind}/${w.b}`);
        if (group) group.refused += again ? 1 : 0, group.calls.push(call);
        else groups.set(`${kind}/${w.b}`, { b: w.b, calls: [call], hung: !!w.hung, refused: again ? 1 : 0 });
      }
    } catch (e) {
      // Those before it were not sent: their lanes are free again.
      s.reset();
      throw e;
    }
    for (const g of groups.values()) this.took(g, 1);
    const out = [...groups.values()];
    if (!room.well || this.pauses.step.until > now) return { groups: out, wait, step: false };
    // Room is left: the next buckets after a broken history, or the next page of a resend.
    try {
      const step = this.host.driver.transaction(() => {
        const open = s.toReopen().slice(0, room.well);
        for (const b of open) s.reopen(b);
        return open.length > 0 || s.resend();
      });
      this.pauses.step.went();
      return { groups: out, wait, step };
    } catch (e) {
      // Nothing of it is in memory, and the calls above go on.
      this.pauses.step.threw();
      console.error("ember: a page of a global index's resend could not be read", e);
      return { groups: out, wait, step: false };
    }
  }

  private took(g: Group, n: 1 | -1): void {
    this.busy[g.hung ? "hung" : "well"] += n * g.calls.length;
    this.busy.refused += n * g.refused;
  }

  /** One request: a bucket's calls, and their answers, saved together. */
  private async deliver(b: number, group: Group): Promise<void> {
    const { calls } = group;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let late = false;
    let out: { replies: GidxReply[] } | { error: string; afterMs: number; refused: boolean };
    try {
      // The time counts from here: also the key's import may never settle.
      const over = new Promise<never>((_, no) => (timer = setTimeout(() => ((late = true), no(new Error(`no answer in ${INDEX_SENDER.timeoutMs / 1000} s`))), INDEX_SENDER.timeoutMs)));
      const r = await Promise.race([this.messages(b, calls).then((m) => (late ? over : this.host.send(b, m))), over]);
      out = r.ok ? { replies: r.replies } : { error: `${r.code}: ${r.message}`, afterMs: (r as { retryAfterMs?: number }).retryAfterMs ?? 0, refused: true };
    } catch (e) {
      out = { error: `Unavailable: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300), afterMs: 0, refused: false };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.took(group, -1);
    }
    // Refused, or restored, since: the tables are not this instance's to write. The next one sends it again.
    if (this.host.sendsAs() === null) return this.source!.reset();
    const s = this.source!;
    const now = Date.now();
    const record = () =>
      calls.forEach((c, i) => {
        const reply = "error" in out ? null : out.replies[i]!;
        if (reply && (reply.ok || (reply.why !== "old" && reply.why !== "secret"))) return s.answer(c, reply, this.host.epoch());
        const { error, afterMs, refused } = "error" in out ? out : { error: REFUSED[(reply as { why: keyof typeof REFUSED }).why], afterMs: 0, refused: true };
        s.failed(c, error, (attempts) => now + Math.max(afterMs, backoffMs(attempts)), refused);
      });
    // The usual batch, and a failure, are one statement: a transaction's guard would cost two rows more.
    if (calls.length === 1 && ("error" in out || s.answersInOne(calls[0]!, out.replies[0]!))) this.alone(record);
    else this.write(record);
  }

  private async messages(b: number, calls: readonly GidxCall[]): Promise<GidxReceiveArgs> {
    const layout = this.host.layout()!;
    const shard = this.host.sendsAs()!;
    const d = await digestsOf(this.secret!);
    const messages = await Promise.all(
      calls.map(async (c) => {
        const { b: _b, pairs, ...rest } = c;
        return { ...rest, shard, check: d.check, pairs: await Promise.all(pairs.map(async (p) => ({ dk: await d.of(c.index, p.key), id: p.id, present: p.present }))) } as GidxMessage;
      }),
    );
    return { b, p: DIR_PROTOCOL, n: layout.n, incarnation: layout.incarnation, calls: messages };
  }

  /** What `fn` changed in memory goes with a transaction that fails. */
  private write<T>(fn: () => T): T {
    return this.alone(() => this.host.driver.transaction(fn));
  }

  private alone<T>(fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      this.source!.reset();
      throw e;
    }
  }

  // ---- what the operator and the walk see

  /** Per index id: the build this shard is done with (0: something is owed). The walk of a build asks this (§3.7). */
  done(): Record<string, number> {
    if (this.closed) return Object.fromEntries(globalIndexesOf(this.host.manifest).map((i) => [i.id, 0]));
    return this.active ? Object.fromEntries([...this.source!.builds()].map(([i, build]) => [i, this.secret ? build : 0])) : {};
  }

  inspect(): IndexInspection[] {
    const rows = (table: string) => this.host.driver.exec(`SELECT 1 AS x FROM "${table}" LIMIT 1`).rows.length > 0;
    if (this.closed) return globalIndexesOf(this.host.manifest).map((i) => ({ index: i.name, rows: rows(i.table), build: 0, target: this.builds.get(i.id) ?? 0, waiting: 0, since: null, failing: 0, lastError: "this shard is not registered under an open bucket layout yet: it keeps and sends nothing" }));
    if (!this.active) return [];
    const done = this.source!.builds();
    return this.source!.indexes.map((i) => ({ index: i.name, rows: rows(i.table), build: done.get(i.id)!, target: this.builds.get(i.id) ?? 0, ...this.source!.lag(i.id) }));
  }
}
