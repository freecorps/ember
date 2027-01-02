// One seed: some clients, what they do, and what goes wrong meanwhile. Then the faults stop, everything has to settle, and the
// history is checked. A seed also draws what kind of run it is (few keys or many, a quick network or a slow one, which faults at
// all): a run with every fault at once never gets far enough to meet the rare ones ("swarm testing").
import type { Seen, Step } from "./app.ts";
import type { Code } from "./build.ts";
import { check, type Op } from "./checker.ts";
import { Device } from "./device.ts";
import { programOf, type Program } from "./isolate.ts";
import { Platform } from "./platform.ts";
import { checkReconnect, type ReconnectFault } from "./range-reconnect.ts";
import { checkRanges, type RangeRuntime } from "./ranges.ts";
import { settled, World } from "./world.ts";

export interface Programs {
  runtime: Program;
  client: Program;
  /** Planted in the platform: an object's sends do not wait for its writes. */
  noOutputGate?: boolean;
  reconnectFault?: ReconnectFault | undefined;
}
export const programsOf = (code: Code): Programs => ({ runtime: programOf(code.runtime), client: programOf(code.client) });

export interface Outcome {
  seed: number;
  /** What is wrong, or null. */
  violation: string | null;
  digest: number;
  events: number;
  ops: number;
  counts: Record<string, number>;
  log: string[];
}

const SHARD = "t:one";
const MINUTE = 60_000;
/** How long things may take to settle once nothing goes wrong: the longest backoffs of client, alarm and jobs fit. */
const CALM = 15 * MINUTE;

/** The run whose code is running: a rejection that nobody handles belongs to it. */
let current: World | null = null;
export function unhandled(e: unknown): void {
  const text = (e as Error)?.stack ?? String(e);
  if (text.includes("simulator: this instance of the object is over")) return;
  if (!current) throw e;
  current.broken.push(`unhandled rejection: ${text}`);
}

export async function simulate(seed: number, programs: Programs, trace = false): Promise<Outcome> {
  const world = new World(seed, trace);
  current = world;
  const r = world.random("scenario");
  /** A rate that is often zero. */
  const some = <T>(p: number, xs: readonly T[], none: T): T => (r.chance(p) ? r.pick(xs) : none);

  const period = r.pick([200, 2000, 20_000, MINUTE]);
  // How many versions the change log holds: with few, outcomes leave it and resumes come too late for it.
  const config = { changeLogVersions: r.pick([1, 2, 5, 256]) };
  let ranges: RangeRuntime | undefined;
  const platform = new Platform({
    world,
    program: programs.runtime,
    weather: { hopMs: r.pick([1, 10, 100, 800]), flushMs: r.pick([0, 5, 50]), alarmLateMs: r.pick([0, 20, 1000]), flushFails: some(0.3, [0.01, 0.05, 0.2], 0), skewMs: r.pick([0, 0, 50, 3000]), startMs: r.pick([0, 0, 100, 3000]) },
    boot: (x) => {
      ranges ??= x.ranges;
      return x.worker(config);
    },
  });
  platform.noOutputGate = programs.noOutputGate ?? false;

  const keys = ["a", "r", "w"].flatMap((kind) => Array.from({ length: 1 + r.int(3) }, (_, i) => `${kind}${i}`));
  const history: Op[] = [];
  const op = (kind: Op["kind"], steps: Step[]): Op => {
    const o: Op = { id: history.length, kind, steps, outcome: "unknown", begin: world.events, end: Infinity };
    history.push(o);
    return o;
  };
  /** Mutations by `op`, with the job that each one is to start. */
  const calls = new Map<number, { o: Op | null; job: Op | null; device: Device; start: number; fail: boolean; settled: boolean }>();
  const answered = (id: number, result: { ok: true; value: unknown } | { ok: false; error: unknown }) => {
    const c = calls.get(id)!;
    if (c.settled) return void world.broken.push(`mutation ${id} was answered twice`);
    c.settled = true;
    const outcome = result.ok ? "ok" : (result.error as { outcome?: string }).outcome === "rejected" ? "failed" : "unknown";
    world.count(`mutation ${outcome}`);
    if (outcome === "failed" && !c.fail) world.broken.push(`mutation ${id}: unexpected rejection: ${String(result.ok ? "" : result.error)}`);
    if (result.ok && c.fail) world.broken.push(`mutation ${id}: planned failure succeeded`);
    if (c.o) {
      c.o.outcome = outcome;
      if (outcome !== "unknown") c.o.end = world.events;
      if (result.ok) c.o.seen = result.value as Seen[];
    }
    if (c.job) {
      if (outcome === "failed") c.job.outcome = "failed";
      c.job.owed = result.ok;
    }
  };

  // ------------------------------------------------------------------------------------------------ what clients do
  let value = 0;
  const someSteps = (): Step[] =>
    Array.from({ length: 1 + r.int(4) }, () => {
      const k = r.pick(keys);
      return r.chance(0.4) ? { f: "read", k } : { f: k[0] === "w" ? "write" : "append", k, v: ++value };
    });
  const loss = some(0.3, [0.02, 0.2], 0);
  const devices = Array.from({ length: 1 + r.int(4) }, (_, i) => new Device(world, platform, programs.client, `client${i}`, loss, (args, result) => answered(args.op, result)));
  const watched = devices.map(() => Array.from({ length: r.int(3) }, () => keys.filter(() => r.chance(0.5))).filter((ks) => ks.length));
  /** What each subscription of the running apps shows. */
  const shown = new Map<Device, Array<{ ks: string[]; value?: string; error?: unknown }>>();
  let subscriptions = 0;

  const start = (i: number) => {
    const d = devices[i]!;
    d.start();
    const { client, ref } = d.app!;
    shown.set(d, watched[i]!.map((ks) => {
      const of = subscriptions++;
      const s: { ks: string[]; value?: string; error?: unknown } = { ks };
      client.subscribe(ref("app:read"), { ks }, { shard: SHARD }, (x: { value?: Seen[]; error?: unknown }) => {
        s.error = x.error;
        if (x.value === undefined || x.error) return;
        const text = JSON.stringify(x.value);
        if (text === s.value) return;
        s.value = text;
        Object.assign(op("live", ks.map((k) => ({ f: "read", k }))), { seen: JSON.parse(text), outcome: "ok", end: world.events, of });
      });
      return s;
    }));
  };
  const kill = (d: Device) => {
    d.kill();
    shown.delete(d);
  };
  const read = async (d: Device, ks: string[], o: Op): Promise<boolean> => {
    const { client, ref } = d.app!;
    try {
      const seen = (await client.query(ref("app:read"), { ks }, { shard: SHARD })) as Seen[];
      Object.assign(o, { seen, outcome: "ok", end: world.events });
      return true;
    } catch {
      return false;
    }
  };
  const mutate = (d: Device) => {
    const { client, ref } = d.app!;
    const kind = r.next();
    const steps = someSteps();
    const id = calls.size;
    const later = kind < lateJobs;
    const o = later ? null : op("txn", steps);
    const job = later ? op("job", steps) : null;
    const fail = !later && r.chance(0.1);
    calls.set(id, { o, job, device: d, start: d.starts, fail, settled: false });
    const args = later ? { steps, ms: r.pick([0, 0, 50, 5000]), op: id } : { steps, op: id, ...(fail ? { fail: true } : {}) };
    client.mutation(ref(later ? "app:later" : "app:txn"), args, { shard: SHARD }).then(
      (v: unknown) => answered(id, { ok: true, value: v }),
      (error: unknown) => answered(id, { ok: false, error }),
    );
  };
  const lateJobs = some(0.5, [0.1, 0.4], 0);
  const queries = r.pick([0, 0.2, 0.5]);
  const at = (what: string, f: () => void) => world.after(r.int(period), what, f);

  devices.forEach((d, i) => {
    world.after(r.chance(0.7) ? 0 : r.int(period), `${d.name} starts`, () => start(i));
    for (let n = 1 + r.int(12); n > 0; n--)
      at(`${d.name} acts`, () => {
        if (!d.app) return;
        if (!r.chance(queries)) return mutate(d);
        const ks = keys.filter(() => r.chance(0.5));
        if (ks.length) void read(d, ks, op("query", ks.map((k) => ({ f: "read", k }))));
      });
    const away = r.pick([10, 1000, 10_000]);
    for (let n = some(0.3, [1, 3], 0); n > 0; n--)
      at(`${d.name} is killed`, () => {
        if (!d.app) return;
        kill(d);
        world.after(r.int(away), `${d.name} starts again`, () => d.app || start(i));
      });
    for (let n = some(0.3, [1, 4], 0); n > 0; n--) at(`${d.name}'s sockets break`, () => d.cut());
    for (let n = some(0.2, [1, 2], 0); n > 0; n--)
      at(`${d.name} loses its network`, () => {
        d.network(false);
        world.after(r.int(away), `${d.name} has a network again`, () => d.network(true));
      });
  });
  const someObject = () => r.pick([...platform.objects.values(), platform.object(SHARD)]);
  for (let n = some(0.5, [1, 3, 8], 0); n > 0; n--) at("a crash", () => someObject().crash("planned"));
  for (let n = some(0.4, [2, 10], 0); n > 0; n--) at("an eviction", () => someObject().evict());

  // ------------------------------------------------------------------------------------------------ the run
  let over = false;
  world.after(period, "the end of the faults", () => (over = true));
  await world.run(() => over, period);
  platform.weather.flushFails = 0;
  devices.forEach((d, i) => {
    d.loss = 0;
    d.network(true);
    if (!d.app) start(i);
  });

  // Receipts travel through an application query. No runtime version, dedup state or internal order enters the oracle.
  const audit = (rows: { op: number; seen: string }[], scheduled: number[], final: Op): string | null => {
    const schedules = new Set<number>();
    for (const id of scheduled) {
      if (!calls.get(id)?.job) return `unexpected schedule for mutation ${id}`;
      if (schedules.has(id)) return `scheduling mutation ${id} ran twice`;
      schedules.add(id);
    }
    const receipts = new Map<number, Seen[]>();
    for (const { op, seen } of rows) {
      if (!calls.has(op)) return `receipt of an unknown call ${op}`;
      if (receipts.has(op)) return `mutation ${op} ran twice`;
      receipts.set(op, JSON.parse(seen));
    }
    const recovered = new Map<Op, Op>();
    for (const [id, c] of calls) {
      const call = (c.o ?? c.job)!;
      const seen = receipts.get(id);
      if (c.job && !schedules.has(id) && (c.job.owed || seen)) return `scheduling mutation ${id} receipt is lost`;
      if (!seen) {
        if (call.outcome === "ok" || call.owed) return `mutation ${id} answered but its receipt is lost`;
        recovered.set(call, { ...call, outcome: "failed" });
        continue;
      }
      if (c.fail || call.outcome === "failed") return `failed mutation ${id} left a receipt`;
      if (call.seen && JSON.stringify(call.seen) !== JSON.stringify(seen)) return `mutation ${id} answered differently from its receipt`;
      recovered.set(call, { ...call, outcome: "ok", seen, owed: call.kind === "job" });
    }
    return check(history.map((o) => recovered.get(o) ?? o), final);
  };

  const problems = async (): Promise<string | null> => {
    // A call whose app was killed before it had stored it is nobody's to finish.
    const open = () => [...calls].filter(([id, c]) => !c.settled && (c.device.starts === c.start || c.device.stored.has(id)));
    let left = -1;
    const settled = await world.run(() => (left === world.events ? false : ((left = world.events), open().length === 0)), period + CALM);
    if (!settled) return `mutations without an answer, long after the faults ended: ${open().map(([id]) => id).join(", ")}`;

    const reader = new Device(world, platform, programs.client, "reader", 0, () => {});
    reader.start();
    const { client, ref } = reader.app!;
    let wrong = "";
    let recheck = false;
    for (;;) {
      const final = op("query", keys.map((k) => ({ f: "read", k })));
      // Detach before awaiting. Subscriptions may report new values while this query is in flight.
      history.pop();
      let scheduled: number[] = [];
      let receipts: { op: number; seen: string }[] = [];
      let done = false;
      let ok = false;
      void client.query(ref("app:inspect"), { ks: keys }, { shard: SHARD }).then(
        (result: { values: Seen[]; receipts: typeof receipts; scheduled: number[] }) => {
          Object.assign(final, { seen: result.values, outcome: "ok", end: world.events });
          receipts = result.receipts;
          scheduled = result.scheduled;
          world.observe(JSON.stringify(result));
          ok = done = true;
        },
        () => (done = true),
      );
      if (!(await world.run(() => done, period + 2 * CALM))) return wrong || "the last read never ended";
      wrong = ok ? unfinished(final, new Set(receipts.map((r) => r.op)), scheduled) : "the last read failed";
      if (!wrong) {
        const error = audit(receipts, scheduled, final);
        if (error || recheck) return error;
        // Check again after buffered frames, and after minutes of alarm traffic for a scheduled job.
        // The first snapshot stays in the history so a second one cannot hide a transient anomaly.
        recheck = true;
        history.push(final);
        let elapsed = false;
        world.after(scheduled.length ? 6 * MINUTE : 10_000, "check for late effects", () => (elapsed = true));
        if (!(await world.run(() => elapsed, period + 2 * CALM))) return "late effects did not settle";
        continue;
      }
      // Seed 44: a job can commit and publish while an older read travels back. Keep it as an ordinary
      // overlapping read. Only the snapshot after all owed jobs ran can serve as the final state.
      if (ok) history.push(final);
      let slept = false;
      world.after(1000, "look again", () => (slept = true));
      if (!(await world.run(() => slept, period + 2 * CALM))) return wrong;
    }
  };
  const unfinished = (final: Op, received: Set<number>, scheduled: number[]): string => {
    for (const id of scheduled) if (!received.has(id)) return `job ${id} never ran, though its schedule committed`;
    for (const [id, call] of calls) if (call.job?.owed && !received.has(id)) return `job ${id} never ran, though the mutation that scheduled it was answered`;
    const now = new Map(final.steps.map((s, i) => [s.k, final.seen![i]!]));
    for (const o of history)
      if (o.owed) for (const s of o.steps) if (s.f === "append" && !(now.get(s.k) as number[]).includes(s.v)) return `job ${o.id} never ran, though the mutation that scheduled it was answered: ${s.k} lacks ${s.v}`;
    for (const [d, subs] of shown)
      for (const s of subs) {
        const is = JSON.stringify(s.ks.map((k) => now.get(k)));
        if (s.error) return `a subscription of ${d.name} to ${s.ks.join()} ended in an error: ${String(s.error)}`;
        if (s.value !== is) return `a subscription of ${d.name} to ${s.ks.join()} shows ${s.value}, and never came to ${is}`;
      }
    return "";
  };

  let violation = await problems();
  for (const d of devices) if (d.app) d.app.isolate.dead = true;
  platform.close();
  // No change to the scheduler or random streams of the original history.
  if (!violation && !world.broken.length) violation = ranges ? await checkRanges(world, ranges, programs.client) : "routing: no runtime bundle";
  if (!violation && !world.broken.length && seed % 32 === 0) violation = await checkReconnect(world, programs);
  // A detached rejection from the last dispatch belongs to this seed, even on the last run of a worker.
  await settled();
  if (world.broken.length) violation = [...(violation ? [violation] : []), ...world.broken].join("\n");
  current = null;
  world.observe(JSON.stringify({ history, violation }));
  return { seed, violation, digest: world.digest >>> 0, events: world.events, ops: history.length, counts: world.counts, log: world.log };
}
