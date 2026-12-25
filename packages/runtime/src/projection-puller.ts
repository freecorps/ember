// `global:main`'s side of projections with a named target in the runtime (docs/design/projections.md §2.1, #249 slice B4): it asks the
// index buckets for the rows of its table, one question at a time for each bucket and projection. What an answer means is
// `ProjectionTarget` (server `projection-target.ts`). Each answer is a mutation of its own, so its other work goes in between.
//
// What is still to be read is on disk, and so is what a bucket owes. In memory is only who has given notice since.

import { DIR_PROTOCOL, partitionOf, ProjectionTarget, targetsOf, type DirLayoutRecord, type HopAnswer, type HopCheck, type ProjectionApplied, type ProjectionApplyArgs, type ProjectionDefinition, type ProjectionHopAsk, type ProjectionHopRow, type ProjectionTargetStatus } from "@freecorps/ember-server";
import { withTimeout } from "./directory-merge.ts";
import type { DirAnswer, DirLayoutArgs } from "./directory.ts";
import { backoffMs } from "./index-sender.ts";
import type { DoSqlDriver } from "./sql-driver.ts";

export const PROJECTION_PULLER = {
  timeoutMs: 10_000,
  /** Questions under way at once. */
  lanes: 6,
  /** The alarm behind questions that go on after the turn or the call that began them. */
  fallbackMs: 30_000,
};

export type ProjectionPullArgs = DirLayoutArgs & ProjectionHopAsk;
/** A bucket's notice: these projections have something to read. */
export type ProjectionNoticeArgs = DirLayoutArgs & { projs: string[] };
/** `follows`: those of the notice that this version has a table for. */
export type ProjectionNoticeAnswer = { ok: true; follows: string[] } | { ok: false; message: string };

export type ProjectionPullerHost = {
  driver: DoSqlDriver;
  projections: readonly ProjectionDefinition[];
  epoch(): string;
  /** Names the deploy that runs. */
  deploy: string;
  /** It may read and write: no refused migration, no restore under way. */
  free(): boolean;
  /** The layout, once this shard knows that it is open (`IndexSenderHost.layout`). */
  layout(): DirLayoutRecord | null;
  ask(b: number, a: ProjectionPullArgs): Promise<DirAnswer<{ answer: HopAnswer<ProjectionHopRow> }>>;
  /** One `_ember:projectionApply` through the shard's commit queue. */
  apply(a: ProjectionApplyArgs): Promise<ProjectionApplied>;
  armedAt(): number | null;
  arm(): void;
  keepAlive(p: Promise<unknown>): void;
};

/** A bucket and a projection. */
type Lane = { proj: string; b: number; running: boolean; failures: number; retryAt: number; erase: Array<{ shard: string; done: () => void; failed: (e: Error) => void }> };

export class ProjectionPuller {
  private readonly targets: readonly ProjectionDefinition[];
  private readonly lanes = new Map<string, Lane>();
  /** Those with something to ask. */
  private readonly pending = new Set<Lane>();
  private running = 0;
  private open: { target: ProjectionTarget; layout: DirLayoutRecord; epoch: string } | null = null;
  /** Per projection: the check that this start makes, and its buckets that are still to answer. */
  private readonly checks = new Map<string, { check: HopCheck; left: Set<number> }>();
  private fallback = 0;
  /** Turns in a row that threw, and when the next one is due. */
  private threw = 0;
  private again = 0;

  constructor(private readonly host: ProjectionPullerHost) {
    this.targets = targetsOf(host.projections);
  }

  get active(): boolean {
    return this.targets.length > 0;
  }

  /** The tables wait for a layout that this shard does not know yet. */
  get mustOpen(): boolean {
    return this.active && !this.open && !this.host.layout();
  }

  /** The target, once it can be asked for. The first time, the table is emptied if it is of another version or history, and what is unfinished is noted. */
  private ready(): NonNullable<ProjectionPuller["open"]> | null {
    if (!this.active || !this.host.free()) return null;
    const epoch = this.host.epoch();
    if (this.open?.epoch === epoch) return this.open;
    const layout = this.host.layout();
    if (!layout) return null;
    const target = new ProjectionTarget(this.host.driver, this.targets, layout);
    this.host.driver.transaction(() => target.open(epoch));
    this.pending.clear();
    this.checks.clear();
    for (const { proj, lanes, check } of target.unfinished(Date.now(), this.host.deploy)) {
      if (check) this.checks.set(proj, { check, left: new Set(check.lanes) });
      for (const b of lanes) this.pending.add(this.lane(proj, b));
    }
    return (this.open = { target, layout, epoch });
  }

  private lane(proj: string, b: number): Lane {
    const key = `${b}:${proj}`;
    let l = this.lanes.get(key);
    if (!l) this.lanes.set(key, (l = { proj, b, running: false, failures: 0, retryAt: 0, erase: [] }));
    return l;
  }

  /** A bucket has news. */
  notice(a: ProjectionNoticeArgs): ProjectionNoticeAnswer {
    const known = new Set(this.targets.map((p) => p.manifest.id));
    const follows = a.projs.filter((p) => known.has(p));
    const o = this.ready();
    if (follows.length && (!o || o.layout.n !== a.n || o.layout.incarnation !== a.incarnation)) return { ok: false, message: "global:main cannot read the index buckets now, or knows another layout" };
    for (const p of follows) this.want(this.lane(p, a.b));
    this.kick();
    return { ok: true, follows };
  }

  private want(l: Lane): void {
    // Whoever calls is there: what failed before is no reason to wait.
    l.retryAt = 0;
    this.pending.add(l);
  }

  /** Resolves once no table has a row of `shard` that its bucket does not have: after its bucket forgot it, an operator's `forget` ends with this. */
  async erase(shard: string): Promise<void> {
    if (!this.active) return;
    const o = this.ready();
    if (!o) throw new Error("global:main cannot read the index buckets now: retry");
    const b = partitionOf(shard, o.layout.n);
    const all = this.targets.map(({ manifest }) => {
      const l = this.lane(manifest.id, b);
      return new Promise<void>((done, failed) => {
        l.erase.push({ shard, done, failed });
        this.want(l);
      });
    });
    this.kick();
    await Promise.all(all);
  }

  /** `armAlarm`'s candidate. */
  nextAt(now: number): number | null {
    if (!this.active || !this.host.free()) return null;
    // Not opened yet: the turn does it.
    if (this.open?.epoch !== this.host.epoch()) return this.host.layout() ? Math.max(now, this.again) : null;
    if (this.running) return this.fallback > now ? this.fallback : (this.fallback = now + PROJECTION_PULLER.fallbackMs);
    const at = [...this.pending].map((l) => l.retryAt);
    const refill = this.open.target.refillAt();
    if (refill !== null) at.push(refill);
    return at.length ? Math.max(now, this.again, Math.min(...at)) : null;
  }

  /** In an alarm turn, before it arms: it does not throw, or nothing of the shard would be armed. The questions go on after it. */
  turn(): void {
    try {
      this.begin();
      this.threw = this.again = 0;
    } catch (e) {
      this.again = Date.now() + backoffMs(++this.threw);
      console.error("ember: the tables of the projections could not be brought up to date", e);
    }
  }

  private begin(): void {
    const o = this.ready();
    if (!o) return;
    const now = Date.now();
    const at = o.target.refillAt();
    if (at !== null && at <= now) for (const { proj, b } of this.host.driver.transaction(() => o.target.refill(now))) this.pending.add(this.lane(proj, b));
    this.kick();
  }

  private kick(): void {
    const now = Date.now();
    for (const l of this.pending) {
      if (this.running >= PROJECTION_PULLER.lanes) return;
      if (l.running || l.retryAt > now) continue;
      this.pending.delete(l);
      l.running = true;
      this.running++;
      this.host.keepAlive(
        this.step(l)
          .then(
            (again) => {
              l.failures = 0;
              if (again || l.erase.length) this.pending.add(l);
            },
            (e: Error) => {
              l.retryAt = Date.now() + backoffMs(++l.failures);
              this.pending.add(l);
              this.note(l, e);
              for (const x of l.erase.splice(0)) x.failed(e);
              console.error(`ember: index bucket ${l.b} could not be read for ${tableOf(this.targets, l.proj)}: ${e.message}`);
            },
          )
          .then(() => {
            l.running = false;
            this.running--;
            this.kick();
            this.settled();
          }),
      );
    }
  }

  /** For the operator: the table is not complete until the bucket is read again. */
  private note({ proj, b }: Lane, e: Error): void {
    const o = this.open;
    if (!o || o.epoch !== this.host.epoch() || !this.host.free()) return;
    try {
      this.host.driver.transaction(() => o.target.failed(proj, b, e.message));
      this.asked(o, proj, b);
    } catch (x) {
      console.error(`ember: could not note that index bucket ${b} failed`, x);
    }
  }

  /** The bucket has answered, or it is on disk that it did not. Once that is so of all of them, the check is over. */
  private asked(o: NonNullable<ProjectionPuller["open"]>, proj: string, b: number): void {
    const c = this.checks.get(proj);
    if (this.open !== o || !c?.left.delete(b) || c.left.size) return;
    this.checks.delete(proj);
    this.host.driver.transaction(() => {
      this.host.driver.guard.loneWrite();
      o.target.checked(proj, Date.now(), this.host.deploy, c.check);
    });
  }

  /** Nothing runs any more. An alarm is needed for what waits. */
  private settled(): void {
    if (this.running) return;
    this.fallback = 0;
    const next = this.nextAt(Date.now());
    const armed = this.host.armedAt();
    if (next !== null && (armed === null || armed > next)) this.host.arm();
  }

  /** One question and its answer. Whether there is more to ask at once. */
  private async step(l: Lane): Promise<boolean> {
    const o = this.ready();
    if (!o) throw new Error("global:main is not ready");
    const { proj, b } = l;
    const { n, incarnation } = o.layout;
    const erase = l.erase[0];
    const ask = o.target.ask(proj, b, erase?.shard);
    const { version } = o.target.byId.get(proj)!.manifest;
    const r = await withTimeout(this.host.ask(b, { b, p: DIR_PROTOCOL, n, incarnation, proj, version, ask }), PROJECTION_PULLER.timeoutMs, `index bucket ${b}`);
    if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
    const done = await this.host.apply({ proj, b, epoch: o.epoch, ask, answer: r.answer, aside: erase !== undefined });
    // The table began anew meanwhile, and what is to be asked with it (`ready`).
    if (done.stale) throw new Error("the table began anew while the bucket answered");
    // Under a new token it is asked again.
    if (erase && !("over" in r.answer)) l.erase.shift()!.done();
    this.told(proj, b, done);
    this.asked(o, proj, b);
    return done.again;
  }

  private told(proj: string, b: number, { refused, invalid }: Extract<ProjectionApplied, { stale: false }>): void {
    if (refused.n) console.warn(`ember: ${tableOf(this.targets, proj)} is full: ${refused.n} row${refused.n === 1 ? "" : "s"} of index bucket ${b} left out (${refused.shards.join(", ")}${refused.n > refused.shards.length ? ", ..." : ""}). Raise maxRows, or delete tenants`);
    if (invalid.length) console.error(`ember: ${tableOf(this.targets, proj)} cannot take the row of ${invalid.join(", ")}: it is not what \`value\` says now. Raise the projection's \`version\``);
  }

  /** For the operator. Null: nothing was opened yet. */
  status(): ProjectionTargetStatus[] | null {
    return this.active ? (this.ready()?.target.status() ?? null) : [];
  }
}

const tableOf = (targets: readonly ProjectionDefinition[], proj: string): string => `projection:${targets.find((p) => p.manifest.id === proj)?.name ?? proj}`;
