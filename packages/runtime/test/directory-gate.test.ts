// The registration gate's bounds on simulated time (#218 slice 4a1, docs/design/catalog.md §5, §15 row 28, D-44):
// `RegistrationGate` over a host whose clock only moves when the test runs its timers, so every duration below is exact
// and nothing waits on the wall clock. A hung bucket is an attempt that never answers (its deadline fails it); a
// refused one fails at once. A socket's held mutation is answered by the outcome that ends its wait: `failed` (the
// host closes the socket with 1013) or a success; so its wait is the time from its hold to that outcome.
import { describe, expect, it } from "vitest";
import { GATE_ATTEMPT_MS, GATE_BACKOFF_MAX_MS, GATE_HOLD_MAX_MS, GATE_META, GATE_PERIOD_MAX_MS, RegistrationGate, type GateOutcome } from "../src/directory-gate.ts";

type Timer = { at: number; seq: number; fire: () => void };

/** A gate over an in-memory meta store and a simulated clock. `bucket`: "hang" never answers, "refuse" fails at once. */
function harness(o: { bucket: "hang" | "refuse"; random: number }) {
  const meta = new Map<string, string>();
  const timers: Timer[] = [];
  let now = 0;
  let seq = 0;
  let rpcs = 0;
  const outcomes: Array<{ at: number; o: GateOutcome }> = [];
  const sleep = (ms: number) => new Promise<void>((resolve) => timers.push({ at: now + ms, seq: seq++, fire: resolve }));
  const gate = new RegistrationGate({
    getMeta: (k) => meta.get(k) ?? null,
    setMeta: (k, v) => void meta.set(k, v),
    deleteMeta: (k) => void meta.delete(k),
    transaction: (fn) => fn(),
    attempt: () => {
      rpcs++;
      return o.bucket === "hang" ? new Promise<void>(() => {}) : Promise.reject(new Error("refused"));
    },
    timeout: (p, ms) => Promise.race([p, sleep(ms).then(() => Promise.reject(new Error("deadline")))]),
    sleep,
    now: () => now,
    random: () => o.random,
    settled: (out) => void outcomes.push({ at: now, o: out }),
    registered: () => false,
  });
  /** Lets every promise settle, then fires the next timer (moving the clock to it), until `p` settles. */
  async function drive<T>(p: Promise<T>): Promise<T> {
    let done = false;
    let value: T | undefined;
    void p.then((v) => {
      done = true;
      value = v;
    });
    for (let n = 0; n < 10_000; n++) {
      for (let k = 0; k < 20; k++) await Promise.resolve();
      if (done) return value as T;
      timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const t = timers.shift();
      if (!t) throw new Error("the run waits on nothing");
      now = Math.max(now, t.at);
      t.fire();
    }
    throw new Error("the run never settled");
  }
  return {
    gate,
    meta,
    outcomes,
    rpcs: () => rpcs,
    now: () => now,
    at: (t: number) => void (now = Math.max(now, t)),
    run: () => drive(gate.run()),
  };
}

const until = (h: ReturnType<typeof harness>) => Number(h.meta.get(GATE_META.until));

describe("row 28's bound with a hung bucket (D-44)", () => {
  it("the constants: a period plus its attempt's deadline is 90 s", () => {
    expect([GATE_ATTEMPT_MS, GATE_PERIOD_MAX_MS, GATE_HOLD_MAX_MS]).toEqual([10_000, 80_000, 90_000]);
    expect(GATE_PERIOD_MAX_MS).toBeGreaterThanOrEqual(GATE_BACKOFF_MAX_MS); // the jitter still only lengthens (Y7)
  });

  for (const random of [0, 0.5, 0.999_999]) {
    it(`every held mutation is answered within 90 s, from the in-shard attempts to periods at the cap (random ${random})`, async () => {
      const h = harness({ bucket: "hang", random });
      // The worst first wait: a mutation that arrives as the in-shard run starts (t = 0) waits through its three
      // attempts, the first period and that period's attempt.
      expect(await h.run()).toMatchObject({ ok: false, kind: "entered" });
      expect(h.now()).toBe(3 * GATE_ATTEMPT_MS + 250);
      h.at(until(h)); // the period's alarm
      expect(await h.run()).toMatchObject({ ok: false, kind: "failed" });
      const first = h.now();
      expect(first).toBeLessThanOrEqual(GATE_HOLD_MAX_MS);
      expect(first).toBeLessThanOrEqual(42_000);
      // Every later period: the worst wait is a mutation held as the period starts (right after the failure that began
      // it), answered when the period's attempt fails at its deadline.
      let start = first;
      const waits: number[] = [];
      for (let n = 0; n < 12; n++) {
        h.at(until(h));
        expect(await h.run()).toMatchObject({ ok: false, kind: "failed" });
        waits.push(h.now() - start);
        start = h.now();
      }
      expect(Math.max(...waits)).toBeLessThanOrEqual(GATE_HOLD_MAX_MS);
      expect(h.meta.get(GATE_META.backoff)).toBe(String(GATE_BACKOFF_MAX_MS)); // the cap was reached
      // At the cap: the period is backoff × (1 + random / 2), capped at 80 s, plus the 10 s deadline.
      expect(waits.at(-1)).toBe(Math.min(Math.ceil(GATE_BACKOFF_MAX_MS * (1 + random / 2)), GATE_PERIOD_MAX_MS) + GATE_ATTEMPT_MS);
    });
  }

  it("at the worst jitter a period at the cap holds for exactly 90 s; a socket-less caller waits ≤ 3 × 10 s + 250 ms", async () => {
    const h = harness({ bucket: "hang", random: 0.999_999 });
    await h.run(); // the socket-less caller's answer: the in-shard run's outcome
    expect(h.now()).toBe(30_250);
    for (let n = 0; n < 8; n++) {
      h.at(until(h));
      await h.run();
    }
    const start = h.now();
    h.at(until(h));
    await h.run();
    expect(h.now() - start).toBe(GATE_HOLD_MAX_MS);
  });
});

describe("§5's count bounds, unchanged by the cap (Y7, AA7)", () => {
  /** Bucket RPCs and period ends (one reconnect per holding socket each) in `[from, to)` while the bucket refuses. */
  async function counts(random: number, from: number, to: number) {
    const h = harness({ bucket: "refuse", random });
    let ends = 0;
    await h.run();
    while (until(h) < to) {
      h.at(until(h));
      const before = h.rpcs();
      await h.run();
      if (h.now() >= from) ends++;
      expect(h.rpcs()).toBe(before + 1); // one RPC per period
    }
    return { rpcs: h.rpcs(), ends };
  }

  it("≤ 67 bucket RPCs and ≤ 64 period ends in the first hour, the most at the shortest periods (no jitter)", async () => {
    const worst = await counts(0, 0, 3_600_000);
    expect(worst).toEqual({ rpcs: 67, ends: 64 });
    for (const r of [0.25, 0.5, 0.999_999]) {
      const c = await counts(r, 0, 3_600_000);
      expect(c.rpcs).toBeLessThanOrEqual(67);
      expect(c.ends).toBeLessThanOrEqual(64);
    }
  });

  it("≤ 60 period ends (and bucket RPCs) in a later hour", async () => {
    for (const r of [0, 0.5, 0.999_999]) expect((await counts(r, 3_600_000, 7_200_000)).ends).toBeLessThanOrEqual(60);
  });
});
