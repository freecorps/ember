// R26 (#505): the pass rules of ../killed-jobs-r26.md over what the driver (killed-jobs.ts) read, and the order in which a run
// ends. Neither touches the network, so `killed-jobs.ts selftest` checks both.

type Killer = { state: string; error?: string; attempts: number };
export type Result = {
  shard: string; quietMs?: number; overMs?: number; killers?: Killer[]; starts?: number; good?: number; goodWrong?: unknown[]; notSucceeded?: number; open?: number; woken?: number;
  due?: { rows: number; far?: number; wrong: number };
  /** The action that ends before a killer runs in the same turn. */
  quick?: { state: string; attempts: number; starts: number }; kills?: number; worst?: number; tries?: number[];
  /** How its alarm turns ended, as the tail tells it. */
  outcomes?: Record<string, number>;
  /** What each boot read from `getAlarm()`: `alarm`, the boots an alarm turn followed at once; `other`, the rest. Reported, no rule. */
  boots?: { alarm: Boots; other: Boots };
  error?: string;
};
export type Boots = { null: number; overdue: number; ahead: number };
/** Counts a shard's boots over its lines, in order. */
export function bootsOf(lines: ReadonlyArray<{ kind: string; alarm?: number | null }>): { alarm: Boots; other: Boots } {
  const none = (): Boots => ({ null: 0, overdue: 0, ahead: 0 });
  const out = { alarm: none(), other: none() };
  lines.forEach((l, i) => {
    if (l.kind === "boot") out[lines[i + 1]?.kind === "turn" ? "alarm" : "other"][typeof l.alarm !== "number" ? "null" : l.alarm <= 0 ? "overdue" : "ahead"]++;
  });
  return out;
}
/** `ok` null: not shown or not measured. Never retried. */
export type Check = { q: string; rule: string; ok: boolean | null; got: unknown };

const CPU = ["cpu-0", "cpu-1", "cpu-2", "cpu-3", "eight", "acted"];
const MEM = ["mem-0", "mem-1", "mem-2", "mem-3"];
/** Locally one shard of each kind runs. */
const LOCAL_ONLY = ["cpu-0", "eight", "acted", "mem-0"];
/** `due`: rows due with the jobs. `far`: rows due a day later. */
const JOBS: Record<string, { killers: number; good: number; attempts: number; starts: number; due: number; far: number }> = {
  ...Object.fromEntries([...CPU, ...MEM].map((k) => [k, { killers: 1, good: 69, attempts: 5, starts: 7, due: 5, far: /-[01]$/.test(k) ? 1 : 0 }])),
  eight: { killers: 8, good: 42, attempts: 5, starts: 42, due: 0, far: 0 },
  acted: { killers: 1, good: 20, attempts: 5, starts: 8, due: 0, far: 0 },
  act: { killers: 1, good: 20, attempts: 2, starts: 3, due: 0, far: 0 },
  together: { killers: 0, good: 50, attempts: 0, starts: 0, due: 0, far: 0 },
  timed: { killers: 0, good: 100, attempts: 0, starts: 0, due: 0, far: 0 },
};

export function judge(results: Record<string, Result>, local: boolean): Check[] {
  /** A shard whose run threw, or that was not read to its end, fails its rules: only one that never ran leaves them not shown. */
  const ok = (names: string[], f: (r: Result, want: (typeof JOBS)[string]) => boolean): boolean | null => {
    const want = local ? names.filter((k) => LOCAL_ONLY.includes(k) || names.length === 1) : names;
    const rs = want.flatMap((k) => (results[k] ? [results[k]] : []));
    if (rs.some((r) => r.error || !r.killers || !r.goodWrong || !r.due || r.worst === undefined || !f(r, JOBS[r.shard]!))) return false;
    return rs.length < want.length ? null : true;
  };
  const got = (names: string[], f: (r: Result) => object) => names.flatMap((k) => (results[k] ? [{ shard: k, ...f(results[k]), error: results[k].error }] : []));
  const failed = (r: Result, w: (typeof JOBS)[string]) => r.killers!.length === w.killers && r.killers!.every((k) => k.state === "failed" && k.attempts === w.attempts && /^JobKilled: /.test(k.error ?? "")) && r.starts! <= w.starts;
  const others = (r: Result, w: (typeof JOBS)[string]) => r.good === w.good && r.goodWrong!.length === 0 && r.due!.wrong === 0 && r.due!.rows === w.due && (r.due!.far ?? 0) === w.far;
  /** Memory is shown only if at least one of these turns was really ended by the memory limit: never locally. */
  const byMemory = MEM.some((k) => (results[k]?.outcomes?.exceededMemory ?? 0) > 0);
  const mem = (x: boolean | null) => (x && !byMemory ? null : x);
  const starts = (r: Result) => ({ starts: r.starts, outcomes: r.outcomes });
  const wrong = (r: Result) => ({ wrong: r.goodWrong, due: r.due });
  const all = Object.keys(JOBS);
  const t = results.together;
  const four = local || !t ? null : ok(["together"], (r, w) => r.good === w.good && r.notSucceeded === 0);
  return [
    { q: "1, CPU", rule: "every killer fails with JobKilled after 5 counted attempts, started at most 7 times (eight: 42, acted: 8)", ok: ok(CPU, failed), got: got(CPU, starts) },
    { q: "1, memory", rule: "the same, and the memory limit ended at least one of these turns", ok: mem(ok(MEM, failed)), got: got(MEM, starts) },
    { q: "1, action", rule: "an action that kills before its first I/O fails with JobKilled after its 2 counted attempts, started at most 3 times", ok: ok(["act"], failed), got: got(["act"], starts) },
    { q: "2, CPU", rule: "every other job ran once with no attempt charged, and every due row was delivered once", ok: ok(CPU, others), got: got(CPU, wrong) },
    { q: "2, memory", rule: "the same", ok: mem(ok(MEM, others)), got: got(MEM, wrong) },
    { q: "2, action", rule: "the same", ok: ok(["act"], others), got: got(["act"], wrong) },
    {
      q: "3", rule: "each shard ended by itself, with no request",
      ok: local ? null : ok(all, (r) => Number.isFinite(r.overMs) && r.open === 0 && r.woken === 0 && (r.shard === "together" || r.goodWrong!.length + r.killers!.filter((k) => k.state !== "failed").length === 0)),
      got: got(all, (r) => ({ overMs: r.overMs, open: r.open, woken: r.woken, kills: r.kills, worst: r.worst })),
    },
    { q: "6", rule: "an action that ended before a killer in the same turn started once", ok: ok(["acted"], (r) => r.quick?.state === "success" && r.quick.attempts === 1 && r.quick.starts === 1), got: got(["acted"], (r) => ({ quick: r.quick })) },
    // With no kill, the 50 were not over the limit together: nothing was shown.
    { q: "4", rule: "50 jobs that are over the limit only together: all succeed", ok: four && !t!.kills ? null : four, got: t && { error: t.error, notSucceeded: t.notSucceeded, kills: t.kills, charged: t.goodWrong } },
  ];
}

/** The teardown runs whatever `body` and `finish` (the rules, the evidence) do. */
export async function guarded(body: () => Promise<void>, finish: () => void, teardown: () => Promise<void>, failed: (e: unknown) => void): Promise<void> {
  try {
    try {
      await body();
    } catch (e) {
      failed(e);
    }
    finish();
  } catch (e) {
    failed(e);
  } finally {
    await teardown();
  }
}

/** Throws on the first case that is judged wrong. Returns how many were judged. */
export async function selftest(): Promise<number> {
  let n = 0;
  const expect = (name: string, x: unknown, want: unknown) => {
    n++;
    if (JSON.stringify(x) !== JSON.stringify(want)) throw new Error(`selftest: ${name}: ${JSON.stringify(x)}, not ${JSON.stringify(want)}`);
  };
  const good = () =>
    Object.fromEntries(
      Object.entries(JOBS).map(([shard, w]): [string, Result] => [
        shard,
        { shard, overMs: 1, killers: Array.from({ length: w.killers }, () => ({ state: "failed", error: "JobKilled: x", attempts: w.attempts })), starts: w.starts, good: w.good, goodWrong: [], notSucceeded: 0, open: 0, woken: 0, due: { rows: w.due, far: w.far, wrong: 0 }, ...(shard === "acted" ? { quick: { state: "success", attempts: 1, starts: 1 } } : {}), kills: 3, worst: 2, outcomes: shard.startsWith("mem") ? { exceededCpu: 1, exceededMemory: 1 } : {} },
      ]),
    );
  /** The rules that do not pass once `change` was made, `!` for a failure and `?` for not shown. */
  const judged = (change: (r: Record<string, Result>) => void, local = false) => {
    const r = good();
    change(r);
    return judge(r, local).flatMap((c) => (c.ok ? [] : [`${c.ok === null ? "?" : "!"}${c.q}`]));
  };
  expect("all good", judged(() => {}), []);
  expect("local", judged((r) => (["cpu-1", "cpu-2", "cpu-3", "mem-1", "mem-2", "mem-3"].forEach((k) => delete r[k]), (r["mem-0"]!.outcomes = {})), true), ["?1, memory", "?2, memory", "?3", "?4"]);
  expect("together: attempts charged", judged((r) => (r.together!.goodWrong = [1, 2])), []);
  expect("together: one of 50 failed", judged((r) => (r.together!.notSucceeded = 1)), ["!4"]);
  expect("together: no kill", judged((r) => (r.together!.kills = 0)), ["?4"]);
  expect("together: no kill, and one failed", judged((r) => Object.assign(r.together!, { kills: 0, notSucceeded: 1 })), ["!4"]);
  expect("no turn ended by memory", judged((r) => MEM.forEach((k) => (r[k]!.outcomes = { exceededCpu: 7 }))), ["?1, memory", "?2, memory"]);
  expect("one turn ended by memory", judged((r) => MEM.slice(1).forEach((k) => (r[k]!.outcomes = {}))), []);
  expect("no turn ended by memory, and one charged", judged((r) => MEM.forEach((k) => Object.assign(r[k]!, { outcomes: {}, goodWrong: [1] }))), ["?1, memory", "!2, memory", "!3"]);
  expect("the action that ended started again", judged((r) => (r.acted!.quick!.starts = 2)), ["!6"]);
  expect("the action that ended was charged", judged((r) => (r.acted!.quick!.attempts = 2)), ["!6"]);
  expect("a row due a day later is delivered now", judged((r) => (r["cpu-1"]!.due = { rows: 6, far: 0, wrong: 0 })), ["!2, CPU"]);
  expect("a row due a day later is not there", judged((r) => (r["mem-0"]!.due!.far = 0)), ["!2, memory"]);
  expect("a due row is lost", judged((r) => (r["cpu-3"]!.due!.rows = 4)), ["!2, CPU"]);
  const own: Record<string, string> = { "cpu-2": "CPU", acted: "CPU", eight: "CPU", "mem-3": "memory", act: "action", timed: "", together: "" };
  for (const [k, kind] of Object.entries(own)) {
    const both = (s: string) => (kind ? [`${s}1, ${kind}`, `${s}2, ${kind}`] : []);
    const four = (s: string) => (k === "together" ? [`${s}4`] : k === "acted" ? [`${s}6`] : []);
    for (const [how, x] of Object.entries({ "no turn ended": { overMs: NaN }, "a job left": { open: 1 }, "woken by the request": { woken: 1 } })) expect(`${k}: ${how}`, judged((r) => Object.assign(r[k]!, x)), ["!3"]);
    expect(`${k}: an error`, judged((r) => (r[k] = { shard: k, error: "x" })), [...both("!"), "!3", ...four("!")]);
    expect(`${k}: not read to its end`, judged((r) => (r[k] = { shard: k, overMs: 1 })), [...both("!"), "!3", ...four("!")]);
    expect(`${k}: never ran`, judged((r) => delete r[k]), [...both("?"), "?3", ...four("?")]);
    if (k !== "together") expect(`${k}: a neighbour charged`, judged((r) => (r[k]!.goodWrong = [1])), [...(kind ? [`!2, ${kind}`] : []), "!3"]);
    if (kind) expect(`${k}: a killer pending`, judged((r) => (r[k]!.killers![0]!.state = "pending")), [`!1, ${kind}`, "!3"]);
    if (kind) expect(`${k}: started too often`, judged((r) => r[k]!.starts!++), [`!1, ${kind}`]);
  }
  const boots = [{ kind: "boot", alarm: null }, { kind: "turn" }, { kind: "boot", alarm: -5 }, { kind: "turn" }, { kind: "try" }, { kind: "boot", alarm: 9 }, { kind: "boot", alarm: null }];
  expect("what the boots read", bootsOf(boots), { alarm: { null: 1, overdue: 1, ahead: 0 }, other: { null: 1, overdue: 0, ahead: 1 } });
  const boom = () => {
    throw new Error("x");
  };
  for (const [name, body, finish, failures] of [
    ["well", async () => {}, () => {}, 0],
    ["the run throws", async () => boom(), () => {}, 1],
    ["the rules throw", async () => {}, boom, 1],
    ["both throw", async () => boom(), boom, 2],
  ] as const) {
    let torn = 0;
    let failed = 0;
    await guarded(body, finish, async () => void torn++, () => void failed++);
    expect(`teardown: ${name}`, [torn, failed], [1, failures]);
  }
  return n;
}
