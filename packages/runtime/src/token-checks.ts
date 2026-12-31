// What an opaque token (a session token, an API key) answers now, asked once for every socket that holds it (#651,
// docs/design/contracts.md "Renewal"). Memory only: a new instance asks again.
import type { Identity } from "@freecorps/ember-server";
import { within } from "./slow-sends.ts";
import type { TokenRenewal } from "./config.ts";

/** An answer: the identity the token has now, or null when it is not valid any more. `renewAt`: when its sockets ask again (ms). */
export interface Checked {
  identity: Identity | null;
  renewAt: number;
}

/** A socket that asks. */
export interface Asker {
  /** Read as a check begins. */
  renewal: () => Omit<TokenRenewal, "used">;
  /** Whether it still waits: a check that nobody waits for any more is not begun. */
  waits: () => boolean;
}

/** The checks that one Auth object answers. */
interface Group {
  busy: number;
  line: Array<{ at: number; since: number; waits: () => boolean; turn: (go: boolean) => void }>;
  answeredAt: number;
}

interface Check {
  askers: Set<Asker>;
  /** That of its last check. */
  group?: Group | undefined;
  /** When the check that runs, or the last one, had its place. */
  began: number;
  /** Since when it is insisted on. */
  since?: number | undefined;
  running?: Promise<Checked | null | undefined> | undefined;
  insisting?: Promise<Checked | null> | undefined;
  answer?: Checked | undefined;
  failedAt?: number | undefined;
}

/** The part of an identity's life, at its end, over which its renewals are spread. */
const SPREAD = 0.2;

/** When an identity vouched for until `exp` (seconds) is asked about again: at random in the last fifth of what is left, so sockets opened together do not all ask together. */
export const renewalTime = (exp: number, now = Date.now()): number => Math.floor(exp * 1000 - Math.random() * SPREAD * Math.max(0, exp * 1000 - now));

/**
 * For how many seconds an auth hook that threw `e` checks no more tokens of that client (`EmberAuthVerifyOptions.client`); null: it could not
 * check this one. A 429 alone is not that: it may be what the hook's own HTTP client throws.
 */
export function heldBack(e: unknown): number | null {
  const x = e as { status?: unknown; retryAfter?: unknown } | null | undefined;
  if (typeof x !== "object" || x === null || x.status !== 429 || typeof x.retryAfter !== "number" || Number.isNaN(x.retryAfter)) return null;
  return Math.ceil(Math.min(86_400, Math.max(1, x.retryAfter)));
}

/**
 * The auth hook could not check a token for a reason that anyone can bring about as often as they like (`@freecorps/ember-auth`:
 * a made-up `kid`, #428). Answered as any other (503), but neither logged nor told to `onError`: the hook logs it, now and then.
 */
export const unreported = (e: unknown): boolean => typeof e === "object" && e !== null && (e as { unreported?: unknown }).unreported === true;

export class TokenChecks {
  /**
   * `concurrent`: calls in flight at once to one Auth object, as `shardOf` tells them apart. `total`: to all of them. It leaves
   * their places to the others while up to three hang, and one shard with many tokens never asks more than that at once.
   * `attemptMs`: one call. `insistMs`: how long `insist` goes on. `quietMs`: after a
   * failure, or a token found invalid, nobody asks early again (nor for the invalid one at all) before it has passed.
   * `totalMs`: past it since `insist` began, a token whose try failed is given up, its time in line included.
   */
  readonly limits = { concurrent: 16, total: 64, attemptMs: 10_000, insistMs: 30_000, totalMs: 60_000, quietMs: 5_000, firstWaitMs: 500, maxWaitMs: 8_000 };
  private readonly checks = new Map<string, Check>();
  private readonly groups = new Map<number | undefined, Group>();
  private busy = 0;
  /** Counts those who got in line. */
  private lined = 0;
  /** Per call in flight, the revocations since it began. */
  private readonly revoked = new Set<Array<(identity: Identity) => boolean>>();
  private prunedAt = 0;
  /** The tokens whose clients sent something since the last check that had an answer: of any of their sockets (`TokenRenewal.used`). */
  private readonly inUse = new Set<string>();
  private sweepAt = 1_000;

  /** `verify` as the auth hook has it: null for an invalid token, a throw when it could not be checked. `open`: the tokens of the open sockets. `shardOf`: `EmberAuthHook.shardOf`. */
  constructor(
    private readonly verify: (token: string, renewal: TokenRenewal) => Promise<Identity | null>,
    private readonly open: () => Iterable<string | undefined> = () => [],
    private readonly shardOf: (token: string, renewal: Omit<TokenRenewal, "used">) => number | undefined = () => undefined,
  ) {}

  /** A client that holds `token` sent something. */
  used(token: string): void {
    if (this.inUse.size >= this.sweepAt) {
      const open = new Set(this.open());
      for (const t of this.inUse) if (!open.has(t)) this.inUse.delete(t);
      this.sweepAt = Math.max(1_000, 2 * this.inUse.size);
    }
    this.inUse.add(token);
  }

  /** For an identity that still holds until `exp` (seconds): one try, shared; null right away when the last one just failed. */
  early(token: string, exp: number, by: Asker): Promise<Checked | null> | null {
    const c = this.of(token);
    const known = this.known(c);
    if (known) return Promise.resolve(known);
    if (c.failedAt !== undefined && Date.now() - c.failedAt < this.limits.quietMs) return null;
    c.askers.add(by);
    return this.ask(token, c, by, this.limits.attemptMs, exp).then((a) => a ?? null).finally(() => c.askers.delete(by));
  }

  /**
   * For an identity that ended: tries until there is an answer. Null when its own tries had none for
   * `insistMs`, or nobody's had, or one failed and `totalMs` are over. A line that moves is waited for by a first try, however long it is.
   */
  insist(token: string, by: Asker): Promise<Checked | null> {
    const c = this.of(token);
    const known = this.known(c);
    if (known) return Promise.resolve(known);
    c.askers.add(by);
    return (c.insisting ??= this.untilAnswered(token, c, by).finally(() => (c.insisting = c.since = undefined))).finally(() => c.askers.delete(by));
  }

  /** A revocation: no answer from before it counts for an identity it reaches, not even one on its way. */
  forget(reaches: (identity: Identity) => boolean): void {
    for (const r of this.revoked) r.push(reaches);
    for (const c of this.checks.values()) if (c.answer?.identity && reaches(c.answer.identity)) c.answer = undefined;
  }

  private of(token: string): Check {
    const now = Date.now();
    if (now - this.prunedAt > this.limits.quietMs) {
      this.prunedAt = now;
      for (const [k, c] of this.checks) {
        if (!c.running && !c.insisting && !this.known(c) && now - (c.failedAt ?? 0) > this.limits.quietMs) this.checks.delete(k);
      }
      // (One between two tries reads what others of its group were answered: not from a group that nobody else is put in any more.)
      const held = new Set([...this.checks.values()].map((c) => c.group));
      for (const [k, g] of this.groups) if (!held.has(g) && !g.busy && !g.line.length && this.silent(g, 0)) this.groups.delete(k);
    }
    let c = this.checks.get(token);
    if (!c) this.checks.set(token, (c = { askers: new Set(), began: 0 }));
    return c;
  }

  private known(c: Check): Checked | null {
    return c.answer && Date.now() < c.answer.renewAt ? c.answer : null;
  }

  private waits(c: Check): boolean {
    return [...c.askers].some((a) => a.waits());
  }

  /** Nobody of `g` had an answer in the `insistMs` of someone who waits `since` then. */
  private silent(g: Group | undefined, since = Date.now()): boolean {
    return Date.now() - Math.max(g?.answeredAt ?? 0, since) >= this.limits.insistMs;
  }

  private groupOf(token: string, by: Asker): Group {
    let key: number | undefined;
    try {
      const k: unknown = this.shardOf(token, by.renewal());
      if (typeof k === "number" && Number.isFinite(k)) key = k;
    } catch {
      // One that cannot say: with those that nothing is said of.
    }
    let g = this.groups.get(key);
    if (!g) this.groups.set(key, (g = { busy: 0, line: [], answeredAt: 0 }));
    return g;
  }

  /** Undefined: it was not begun (`place`). */
  private ask(token: string, c: Check, by: Asker, ms: number, exp = 0): Promise<Checked | null | undefined> {
    return (c.running ??= this.attempt(token, c, by, ms, exp).finally(() => (c.running = undefined)));
  }

  /** A place among the calls in flight. False: nobody waits for it any more, or nobody of its group had an answer for `insistMs`. */
  private place(c: Check, g: Group): Promise<boolean> | true {
    if (g.busy >= this.limits.concurrent || this.busy >= this.limits.total) return new Promise((turn) => g.line.push({ at: this.lined++, since: c.since ?? Date.now(), waits: () => this.waits(c), turn }));
    g.busy++;
    this.busy++;
    return true;
  }

  /** The place goes to who is longest in line among those that may have it, or is free again. */
  private leave(left: Group): void {
    left.busy--;
    this.busy--;
    while (this.busy < this.limits.total) {
      let g: Group | undefined;
      for (const x of this.groups.values()) if (x.line.length && x.busy < this.limits.concurrent && (!g || x.line[0]!.at < g.line[0]!.at)) g = x;
      const next = g?.line.shift();
      if (!g || !next) return;
      const go = next.waits() && !this.silent(g, next.since);
      if (go) {
        g.busy++;
        this.busy++;
      }
      next.turn(go);
    }
  }

  private async attempt(token: string, c: Check, by: Asker, ms: number, exp: number): Promise<Checked | null | undefined> {
    const g = (c.group = this.groupOf(token, by));
    if (!(await this.place(c, g))) return undefined;
    c.began = Date.now();
    // What is sent from here on counts for the next check.
    const used = this.inUse.delete(token);
    const renewal = { ...by.renewal(), used };
    try {
      for (;;) {
        const revoked: Array<(identity: Identity) => boolean> = [];
        this.revoked.add(revoked);
        const said = await within(this.verify(token, renewal).then((identity) => ({ identity })), c.began + ms - Date.now()).finally(() => this.revoked.delete(revoked));
        if (!said) throw new Error("no answer in time");
        const { identity } = said;
        const now = (g.answeredAt = Date.now());
        if (identity && revoked.some((reaches) => reaches(identity))) continue;
        const live = identity && !(identity.exp !== undefined && identity.exp * 1000 <= now) ? identity : null;
        const until = live?.exp;
        // No later end than the one it had: the token itself ends then, and asking again before that changes nothing.
        const renewAt = !live ? now + this.limits.quietMs : until === undefined ? now + this.limits.quietMs : until > exp ? renewalTime(until, now) : until * 1000;
        c.failedAt = undefined;
        return (c.answer = { identity: live, renewAt });
      }
    } catch {
      c.failedAt = Date.now();
      if (used) this.inUse.add(token);
      return null;
    } finally {
      this.leave(g);
    }
  }

  private async untilAnswered(token: string, c: Check, by: Asker): Promise<Checked | null> {
    // Its time runs from when a try has its place: that many others ask too says nothing about the `Auth` object.
    let left = this.limits.insistMs;
    c.since = Date.now();
    const end = c.since + this.limits.totalMs;
    let failed = false;
    for (let wait = this.limits.firstWaitMs; ; wait = Math.min(wait * 2, this.limits.maxWaitMs)) {
      const from = Date.now();
      const asked = this.ask(token, c, by, Math.min(this.limits.attemptMs, left));
      const answer = await (failed ? within(asked, end - from) : asked);
      if (answer !== null) return answer ?? null;
      failed = true;
      left -= Date.now() - Math.max(from, c.began);
      const pause = Math.min(left, end - Date.now(), wait * (0.5 + Math.random() / 2));
      if (pause > 0) await new Promise((r) => setTimeout(r, pause));
      left -= pause;
      if (left <= 0 || Date.now() >= end || !this.waits(c) || this.silent(c.group, c.since)) return null;
    }
  }
}
