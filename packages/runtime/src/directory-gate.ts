// The `buckets` layout's registration gate (docs/design/catalog.md §5, slice 4a1): the in-shard attempts, the persisted
// failure state (X-M1) and the period's attempt recorded before it is sent (D-23). Every trigger of an unregistered
// shard's registration (a gated mutation, the boot, a due job, an import, the idle alarm, a re-announce, the period's
// alarm) goes through `run`, which shares one attempt in flight (BB2). What the outcome means for the mutations the
// shard holds (hold, 1013 close, `Unavailable`) is the host's (`settled`). Pure logic over the host's meta: no
// Cloudflare API, so the model and the runtime read the same rule.
//
// Row 28's bound (§15, D-44): a held socket mutation is answered (committed, or its socket closed with 1013) within
// 90 s plus the alarm's latency, even while the bucket hangs. Each attempt has a deadline (`GATE_ATTEMPT_MS`, 10 s,
// DD8's bound for one root round trip) and a period is capped at `GATE_PERIOD_MAX_MS` (80 s), so a period plus its
// attempt is ≤ 90 s; the first period (3 in-shard attempts, ≤ 1.5 s, its attempt) is ≤ 42 s, and a socket-less
// caller waits ≤ 3 × 10 s + 250 ms for its `Unavailable`. The cap only shortens jittered periods at the 60 s backoff
// (to ≤ 1.33 × the backoff, still ≥ it), so the shortest periods, which set the count bounds (≤ 67 bucket RPCs and ≤ 64
// period ends in the first hour, ≤ 60 each later hour, §5), are unchanged; `directory-gate.test.ts` checks all of them
// on simulated time. Past its deadline an attempt counts as failed, and its RPC is abandoned, not cancelled: it may
// still be in flight during the next attempt, so a shard can have more than one `dirRegister` out at once. That is safe:
// the bucket's registration is an idempotent `MIN`/`MAX` upsert, and a late ack registers the shard (the host settles
// what waited).

/** The in-shard attempts' backoff (§5 step 1): 3 attempts, 50 then 200 ms apart. */
export const GATE_ATTEMPT_DELAYS_MS = [50, 200] as const;
/** Row 28's bound on a held socket mutation (§15): ≤ 90 s from its hold to its answer, plus the alarm's latency. */
export const GATE_HOLD_MAX_MS = 90_000;
/** One attempt's deadline (D-44: DD8's 10 s): past it, the attempt counts as failed. */
export const GATE_ATTEMPT_MS = 10_000;
/** A period's cap (D-44): with its attempt's deadline, a period never holds a mutation past `GATE_HOLD_MAX_MS`. */
export const GATE_PERIOD_MAX_MS = GATE_HOLD_MAX_MS - GATE_ATTEMPT_MS;
/** The failure state's backoff (§5 step 2): 1 s, doubling after each further failure, up to 60 s. */
export const GATE_BACKOFF_MIN_MS = 1_000;
export const GATE_BACKOFF_MAX_MS = 60_000;
/** The idle retry after a failure (§5 "when the shard registers"): an hour, plus up to 15 minutes of jitter (`fail`). */
export const GATE_IDLE_RETRY_MS = 3_600_000;

/** Meta keys of the failure state (§5): persisted, so a hibernation eviction does not reset the backoff. */
export const GATE_META = { backoff: "dir_reg_backoff", until: "dir_reg_until", attempt: "dir_reg_attempt", due: "dir_reg_due" } as const;

/**
 * A run's outcome. `entered`: the in-shard attempts failed and the failure state starts (what waited is held to the
 * period's end). `inside`: inside a period, no attempt was made (sockets' mutations held, socket-less callers
 * answered). `failed`: the period's attempt (or, at boot, an unanswered one, D-23) failed: what was held is answered.
 */
export type GateOutcome = { ok: true } | { ok: false; kind: "entered" | "inside" | "failed"; until: number };

export interface GateHost {
  getMeta(k: string): string | null;
  setMeta(k: string, v: string): void;
  deleteMeta(k: string): void;
  transaction(fn: () => void): void;
  /** One pass of §4.2's path (the bucket, or the forward): resolves once registered and persisted, throws otherwise. */
  attempt(): Promise<void>;
  /** `p`, or a rejection once `ms` elapsed (the attempt's deadline; `p` is abandoned, not cancelled). */
  timeout(p: Promise<void>, ms: number): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
  random(): number;
  /** Once per run, before `run` resolves: the shard answers or holds what waited (§5 steps 2 to 4). */
  settled(o: GateOutcome): void;
  /** Whether the shard is registered now, on any path (an earlier attempt's late ack included). */
  registered(): boolean;
}

export class RegistrationGate {
  private flight: Promise<GateOutcome> | null = null;

  constructor(private readonly host: GateHost) {}

  get inFlight(): boolean {
    return this.flight !== null;
  }

  /** The persisted failure state (null: none). */
  state(): { backoff: number; until: number } | null {
    const b = this.host.getMeta(GATE_META.backoff);
    const u = this.host.getMeta(GATE_META.until);
    return b === null || u === null ? null : { backoff: Number(b), until: Number(u) };
  }

  /** When the idle retry is due (null: none). */
  due(): number | null {
    const d = this.host.getMeta(GATE_META.due);
    return d === null ? null : Number(d);
  }

  /**
   * At boot (D-23): an attempt recorded with no outcome is counted as that period's failure (the backoff doubles and
   * the next period starts, in one transaction) instead of being sent again. True when it counted one.
   */
  boot(): boolean {
    const st = this.state();
    if (!st || this.host.getMeta(GATE_META.attempt) === null) return false;
    this.fail(st.backoff);
    return true;
  }

  /** Forgets the failure state (the shard registered, on any path). */
  clear(): void {
    if (this.state() === null && this.due() === null && this.host.getMeta(GATE_META.attempt) === null) return;
    this.host.transaction(() => {
      for (const k of Object.values(GATE_META)) this.host.deleteMeta(k);
    });
  }

  /** The one registration in flight: every trigger shares it (BB2). */
  run(): Promise<GateOutcome> {
    if (this.flight) return this.flight;
    const run = this.decide()
      .then((o) => {
        this.flight = null;
        this.host.settled(o);
        return o;
      })
      .catch((e: unknown) => {
        this.flight = null;
        // A host failure (a meta write) is not an outcome: nothing is settled, the next trigger runs again. Unless an
        // earlier attempt's late ack registered the shard meanwhile: its own settlement skipped while this run was in
        // flight and no trigger runs the gate of a registered shard, so what waited is settled here, as a success (I12).
        if (!this.host.registered()) throw e;
        console.error("ember: shard catalog: the registration run failed after a late ack registered the shard", e);
        try {
          this.clear();
        } catch (c) {
          console.error("ember: shard catalog: clearing the failure state after a late ack", c); // not read once registered
        }
        const ok: GateOutcome = { ok: true };
        this.host.settled(ok);
        return ok;
      });
    this.flight = run;
    return run;
  }

  private async decide(): Promise<GateOutcome> {
    const st = this.state();
    if (st && this.host.now() < st.until) return { ok: false, kind: "inside", until: st.until };
    if (st) {
      // The period's one attempt, recorded before it is sent (D-23): a crash meanwhile is counted at the next boot.
      this.host.setMeta(GATE_META.attempt, String(st.until));
      try {
        await this.host.timeout(this.host.attempt(), GATE_ATTEMPT_MS);
      } catch (e) {
        console.error("ember: shard catalog: the period's registration attempt failed", e);
        return { ok: false, kind: "failed", until: this.fail(st.backoff) };
      }
      this.clear();
      return { ok: true };
    }
    for (let i = 0; ; i++) {
      try {
        await this.host.timeout(this.host.attempt(), GATE_ATTEMPT_MS);
        this.clear();
        return { ok: true };
      } catch (e) {
        if (i >= GATE_ATTEMPT_DELAYS_MS.length) {
          console.error("ember: shard catalog: registration failed 3 times; backing off", e);
          return { ok: false, kind: "entered", until: this.fail(0) };
        }
      }
      await this.host.sleep(GATE_ATTEMPT_DELAYS_MS[i]!);
    }
  }

  /** Records a failure (§5 step 2): the next backoff, its period (jitter only lengthens it, Y7) and the idle retry. */
  private fail(prev: number): number {
    const now = this.host.now();
    const backoff = prev > 0 ? Math.min(prev * 2, GATE_BACKOFF_MAX_MS) : GATE_BACKOFF_MIN_MS;
    // The jitter only lengthens a period (Y7), and the cap keeps a period plus its attempt within row 28's 90 s (D-44).
    const until = now + Math.min(Math.ceil(backoff * (1 + this.host.random() / 2)), GATE_PERIOD_MAX_MS);
    const due = now + Math.ceil(GATE_IDLE_RETRY_MS * (1 + this.host.random() / 4));
    this.host.transaction(() => {
      this.host.setMeta(GATE_META.backoff, String(backoff));
      this.host.setMeta(GATE_META.until, String(until));
      this.host.setMeta(GATE_META.due, String(due));
      this.host.deleteMeta(GATE_META.attempt);
    });
    return until;
  }
}
