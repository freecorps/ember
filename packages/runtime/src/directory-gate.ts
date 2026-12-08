// The `buckets` layout's registration gate (docs/design/catalog.md §5, slice 4a1): the in-shard attempts, the persisted
// failure state (X-M1) and the period's attempt recorded before it is sent (D-23). Every trigger of an unregistered
// shard's registration (a gated mutation, the boot, a due job, an import, the idle alarm, a re-announce, the period's
// alarm) goes through `run`, which shares one attempt in flight (BB2). What the outcome means for the mutations the
// shard holds (hold, 1013 close, `Unavailable`) is the host's (`settled`). Pure logic over the host's meta: no
// Cloudflare API, so the model and the runtime read the same rule.

/** The in-shard attempts' backoff (§5 step 1): 3 attempts, 50 then 200 ms apart. */
export const GATE_ATTEMPT_DELAYS_MS = [50, 200] as const;
/** One attempt's deadline: past it, the attempt counts as failed (the legacy source's per-attempt timeout, CR5). */
export const GATE_ATTEMPT_MS = 30_000;
/** The failure state's backoff (§5 step 2): 1 s, doubling after each further failure, up to 60 s. */
export const GATE_BACKOFF_MIN_MS = 1_000;
export const GATE_BACKOFF_MAX_MS = 60_000;
/** The idle retry after a failure (§5 "when the shard registers"): hourly, with jitter. */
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
  sleep(ms: number): Promise<void>;
  now(): number;
  random(): number;
  /** Once per run, before `run` resolves: the shard answers or holds what waited (§5 steps 2 to 4). */
  settled(o: GateOutcome): void;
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
        // A host failure (meta write) is not an outcome: nothing is settled, the next trigger runs again.
        this.flight = null;
        throw e;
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
        await this.host.attempt();
      } catch (e) {
        console.error("ember: shard catalog: the period's registration attempt failed", e);
        return { ok: false, kind: "failed", until: this.fail(st.backoff) };
      }
      this.clear();
      return { ok: true };
    }
    for (let i = 0; ; i++) {
      try {
        await this.host.attempt();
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
    const until = now + Math.ceil(backoff * (1 + this.host.random() / 2));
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
