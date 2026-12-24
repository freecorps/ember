// What an opaque token (a session token, an API key) answers now, asked once for every socket that holds it (#651,
// docs/design/contracts.md "Renewal"). Memory only: a new instance asks again.
import type { Identity } from "@freecorps/ember-server";

/** An answer: the identity the token has now, or null when it is not valid any more. `renewAt`: when its sockets ask again (ms). */
export interface Checked {
  identity: Identity | null;
  renewAt: number;
}

interface Check {
  running?: Promise<Checked | null> | undefined;
  insisting?: Promise<Checked | null> | undefined;
  answer?: Checked | undefined;
  failedAt?: number | undefined;
}

/** The part of an identity's life, at its end, over which its renewals are spread. */
const SPREAD = 0.2;

/** When an identity vouched for until `exp` (seconds) is asked about again: at random in the last fifth of what is left, so sockets opened together do not all ask together. */
export const renewalTime = (exp: number, now = Date.now()): number => Math.floor(exp * 1000 - Math.random() * SPREAD * Math.max(0, exp * 1000 - now));

/** `p`, or null after `ms`. Its timer goes with it: one left behind would keep the object from hibernating. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

export class TokenChecks {
  /**
   * `concurrent`: calls in flight at once. `attemptMs`: one call. `insistMs`: how long `insist` goes on. `quietMs`: after a
   * failure, or a token found invalid, nobody asks early again (nor for the invalid one at all) before it has passed.
   */
  readonly limits = { concurrent: 16, attemptMs: 10_000, insistMs: 30_000, quietMs: 5_000, firstWaitMs: 500, maxWaitMs: 8_000 };
  private readonly checks = new Map<string, Check>();
  private readonly queue: Array<() => void> = [];
  private busy = 0;
  private generation = 0;
  private prunedAt = 0;

  /** `verify` as the auth hook has it: null for an invalid token, a throw when it could not be checked. */
  constructor(private readonly verify: (token: string) => Promise<Identity | null>) {}

  /** For an identity that still holds until `exp` (seconds): one try, shared; null right away when the last one just failed. */
  early(token: string, exp: number): Promise<Checked | null> | null {
    const c = this.of(token);
    const known = this.known(c);
    if (known) return Promise.resolve(known);
    if (c.failedAt !== undefined && Date.now() - c.failedAt < this.limits.quietMs) return null;
    return this.ask(token, c, exp);
  }

  /** For an identity that ended: tries until there is an answer; null when there was none for `insistMs`. */
  insist(token: string): Promise<Checked | null> {
    const c = this.of(token);
    const known = this.known(c);
    if (known) return Promise.resolve(known);
    return (c.insisting ??= this.untilAnswered(token, c).finally(() => (c.insisting = undefined)));
  }

  /** A revocation: no answer from before it counts, not even one on its way. */
  forget(): void {
    this.generation++;
    for (const c of this.checks.values()) c.answer = undefined;
  }

  private of(token: string): Check {
    const now = Date.now();
    if (now - this.prunedAt > this.limits.quietMs) {
      this.prunedAt = now;
      for (const [k, c] of this.checks) {
        if (!c.running && !c.insisting && !this.known(c) && now - (c.failedAt ?? 0) > this.limits.quietMs) this.checks.delete(k);
      }
    }
    let c = this.checks.get(token);
    if (!c) this.checks.set(token, (c = {}));
    return c;
  }

  private known(c: Check): Checked | null {
    return c.answer && Date.now() < c.answer.renewAt ? c.answer : null;
  }

  private ask(token: string, c: Check, exp = 0): Promise<Checked | null> {
    return (c.running ??= this.attempt(token, c, exp).finally(() => (c.running = undefined)));
  }

  private async attempt(token: string, c: Check, exp: number): Promise<Checked | null> {
    if (this.busy >= this.limits.concurrent) await new Promise<void>((r) => this.queue.push(r));
    else this.busy++;
    try {
      for (;;) {
        const generation = this.generation;
        const said = await within(this.verify(token).then((identity) => ({ identity })), this.limits.attemptMs);
        if (!said) throw new Error("no answer in time");
        const { identity } = said;
        if (generation !== this.generation) continue;
        const now = Date.now();
        const live = identity && !(identity.exp !== undefined && identity.exp * 1000 <= now) ? identity : null;
        const until = live?.exp;
        // No later end than the one it had: the token itself ends then, and asking again before that changes nothing.
        const renewAt = !live ? now + this.limits.quietMs : until === undefined ? now + this.limits.quietMs : until > exp ? renewalTime(until, now) : until * 1000;
        c.failedAt = undefined;
        return (c.answer = { identity: live, renewAt });
      }
    } catch {
      c.failedAt = Date.now();
      return null;
    } finally {
      // The place goes to the next in line, or is free again.
      const next = this.queue.shift();
      if (next) next();
      else this.busy--;
    }
  }

  private async untilAnswered(token: string, c: Check): Promise<Checked | null> {
    const until = Date.now() + this.limits.insistMs;
    for (let wait = this.limits.firstWaitMs; ; wait = Math.min(wait * 2, this.limits.maxWaitMs)) {
      const left = until - Date.now();
      if (left <= 0) return null;
      const answer = await within(this.ask(token, c), left);
      if (answer) return answer;
      const pause = Math.min(Math.max(0, until - Date.now()), wait * (0.5 + Math.random() / 2));
      await new Promise((r) => setTimeout(r, pause));
    }
  }
}
