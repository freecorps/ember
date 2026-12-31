// What buckets that hang, refuse or are slow cost the others (docs/design/routing.md §3.3, #706), in the simulation of sender-sim.ts:
// `bun run --cwd packages/runtime test:model:gidx-sender`. The clock is the simulation's, so every number is the same at each run.
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { GidxSource } from "../../../server/src/index.ts";
import { INDEX_SENDER } from "../../src/index-sender.ts";
import { world, type Does, type World } from "./sender-sim.ts";

const range = (n: number, from = 0) => Array.from({ length: n }, (_, i) => from + i);
const WELL: Does = { ms: 60, what: "apply" };
const HANG: Does = { ms: 16_000, what: "lose" };
let failed = 0;
function check(what: string, value: number, most: number): void {
  const ok = value <= most;
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}: ${value} (at most ${most})`);
}
const s = (ms: number) => Math.round(ms / 10) / 100;

/** Seconds from a commit with keys of `hung` buckets, whose calls end after `hold` ms, on: how long a commit each second to one that is well took. */
const healthy = (hung: number, hold: number) =>
  world({ connections: 6, does: (b) => (b < hung ? { ms: hold, what: "lose" } : WELL) }, async (w) => {
    w.commit(...range(hung));
    for (let i = 0; i < 90; i++) {
      await w.until(1000 * i + 500);
      w.commit(100 + (i % 20));
    }
    await w.until(400_000);
    const t = range(20, 100).flatMap((b) => w.took(b)).sort((x, y) => x - y);
    if (t.length !== 90) throw new Error(`${90 - t.length} commits never arrived`);
    return [t[44]!, t[80]!, t[89]!, t.reduce((x, y) => x + y, 0) / 90].map(s);
  });
// p50, p90, the slowest and the mean of the sender from before #706, which gave each call 10 s (af59b369d, in this same simulation).
const BEFORE: Array<[hung: number, hold: number, was: number[]]> = [
  [3, 16_000, [0.06, 0.06, 0.06, 0.06]], [4, 16_000, [0.06, 0.06, 4.56, 0.2]], [5, 16_000, [0.06, 0.06, 4.56, 0.2]], [6, 16_000, [0.06, 8.62, 25.74, 2.17]],
  [8, 16_000, [0.06, 6.68, 15.56, 1.7]], [12, 16_000, [15.68, 50.8, 59.56, 18.63]], [6, 12_000, [0.06, 4.62, 21.68, 1.36]], [12, 12_000, [0.06, 22.56, 59.56, 8.26]], [6, 20_000, [0.06, 18.56, 29.68, 5.18]],
];
for (const [hung, hold, was] of BEFORE) {
  const now = await healthy(hung, hold);
  for (const [i, of] of ["p50", "p90", "slowest", "mean"].entries()) check(`${hung} hung for ${hold / 1000} s: ${of} of the healthy`, now[i]!, was[i]!);
}

// Where they are slower than before #706, which is accepted (routing.md §3.3 has the table): the limits are what they are now.
const SLOWER: Array<[hung: number, hold: number, now: number[]]> = [
  [8, 5000, [0.06, 0.68, 8.56, 0.57]], [10, 5000, [0.06, 0.8, 9.56, 0.63]], [12, 5000, [0.06, 5.62, 14.56, 1.32]], [24, 5000, [0.06, 20.68, 25.56, 4.69]],
  [16, 16_000, [41.62, 87.74, 98.04, 45.36]], [24, 16_000, [82.86, 124.74, 133.56, 79.73]], [10, 20_000, [23.74, 48.8, 57.74, 24.36]], [12, 20_000, [30.68, 65.28, 70.16, 34.54]], [16, 20_000, [64.04, 99.56, 109.86, 65.46]], [24, 20_000, [95.28, 131.52, 139.98, 91.2]],
];
for (const [hung, hold, most] of SLOWER) {
  const now = await healthy(hung, hold);
  for (const [i, of] of ["p50", "p90", "slowest", "mean"].entries()) check(`slower than before, ${hung} hung for ${hold / 1000} s: ${of} of the healthy`, now[i]!, most[i]!);
}

/** The next call to `b` after its first: seconds from when that one's answer, `ms` after it, came. */
const next = async (w: World, b: number, ms: number) => {
  for (let t = w.now(); t < 400_000; t += 100) {
    await w.until(t);
    const at = w.arrivals.filter((a) => a.b === b).map((a) => a.at);
    if (at.length > 1) return s(at[1]! - at[0]! - ms);
  }
  return Infinity;
};
for (const hung of [22, 150]) {
  const gap = await world({ does: (b, n) => (b < 255 ? HANG : n === 1 ? { ms: 3000, what: "shed" } : WELL) }, async (w) => {
    w.commit(...range(hung));
    await w.until(1);
    w.commit(255);
    return next(w, 255, 3000);
  });
  // §3.5: the bucket says `complete: false` for 120 s after it refused.
  check(`refused after 3 s, behind ${hung} that hang: the next call`, gap, 2);
}
// The gap of §3.5: the shard restarts after it gave the call up and before the refusal, which nobody hears, so the lane is one that hangs.
for (const [hung, most] of [[22, 90], [30, 130]] as const) {
  const gap = await world({ connections: 6, does: (b, n) => (b < 255 ? HANG : n === 1 ? { ms: 3000, what: "shed" } : WELL) }, async (w) => {
    w.commit(...range(hung));
    await w.until(1);
    w.commit(255);
    while (!w.arrivals.some((a) => a.b === 255)) await w.until(w.now() + 100);
    await w.until(w.arrivals.find((a) => a.b === 255)!.at + 2500);
    w.restart();
    return next(w, 255, 3000);
  });
  check(`refused after 3 s, behind ${hung} that hang, and a restart in between: the next call`, gap, most);
}
for (const n of [31, 50]) {
  const gap = await world({ does: (b, k) => (b < 255 ? { ms: 1900, what: "shed" } : k === 1 ? HANG : WELL) }, async (w) => {
    w.commit(255);
    await w.until(1);
    w.commit(...range(n));
    return next(w, 255, 0);
  });
  check(`one call lost, ${n} buckets that refuse after 1.9 s: its next call`, gap, (INDEX_SENDER.firstMs + 2000) / 1000);
}
check("one call lost: until its key arrived", await world({ connections: 6, does: (_b, k) => (k === 1 ? HANG : WELL) }, async (w) => (w.commit(1), await w.until(60_000), s(w.took(1)[0]!))), 3.1);
check("no bucket answers for 8 s: until the key arrived", await world({ connections: 6, does: (_b, _k, at) => (at < 8000 ? HANG : WELL) }, async (w) => (w.commit(1), await w.until(60_000), s(w.took(1)[0]!))), 15);
check(
  "a bucket that takes 1.5 s and 2.5 s in turn: calls for 60 commits",
  await world({ connections: 6, does: (_b, k) => ({ ms: k % 2 ? 1500 : 2500, what: "apply" }) }, async (w) => {
    for (let i = 0; i < 60; i++) {
      await w.until(i * 5000);
      w.commit(7);
    }
    await w.until(400_000);
    return w.calls();
  }),
  61,
);
/**
 * #864: a commit each second (or `every` ms) to buckets that are well, `hung` buckets whose calls end after `hold` ms, and one lost call to yet another bucket that is
 * well, at each second of 90 (or `seconds`). How long that commit's key took: how many took over 3 s, the mean and the longest.
 */
const LOST = 200;
const lostCall = async (hung: number, hold: number, every = 1000, seconds = 90): Promise<[over: number, mean: number, longest: number]> => {
  const took: number[] = [];
  for (const at of range(seconds, 1)) {
    took.push(await world({ connections: 6, does: (b, n) => (b < hung ? { ms: hold, what: "lose" } : b === LOST && n === 1 ? HANG : WELL) }, async (w) => {
      if (hung) w.commit(...range(hung));
      for (let i = 0; i < ((at + 60) * 1000) / every && !w.took(LOST).length; i++) {
        await w.until(every * i + every / 2);
        w.commit(100 + (i % 20));
        if ((i + 1) * every !== 1000 * at) continue;
        await w.until(1000 * at);
        w.commit(LOST);
      }
      await w.until(w.now() + 1000);
      return w.took(LOST)[0] ?? Infinity;
    }));
  }
  return [took.filter((t) => t > 3000).length, s(took.reduce((x, y) => x + y, 0) / took.length), s(Math.max(...took))];
};
// Most of them wait for the end of a run whose last 10 s began (routing.md §3.3 has the table). The limits have some air above that.
const LOST_CALL: Array<[hung: number, hold: number, now: number[]]> = [
  [0, 0, [0, 2.96, 2.96]], [1, 10_000, [0, 2.96, 2.96]], [1, 16_000, [0, 2.96, 2.96]], [2, 10_000, [7, 3.2, 9.06]], [3, 10_000, [44, 5.01, 12.06]], [4, 10_000, [49, 5.4, 18.12]],
  [2, 16_000, [23, 3.95, 15.06]], [3, 16_000, [50, 5.51, 15.36]], [4, 16_000, [69, 8.4, 20.06]],
];
for (const [hung, hold, now] of LOST_CALL) {
  const got = await lostCall(hung, hold);
  // With one that hangs at most, 2.96 s is so near to 3 s that the count would say nothing: the longest does.
  const air = hung > 1 ? [5, 0.5, 1.5] : [0, 0.14, 0.14];
  for (const [i, of] of ["how many of 90 took over 3 s", "mean", "longest"].entries()) if (i || hung > 1) check(`one call lost at each second of 90, ${hung} hung for ${hold / 1000} s: ${of}`, got[i]!, s(1000 * (now[i]! + air[i]!)));
}
// The same with none that hangs and a commit every 50 ms, so that a call (60 ms) is always open: the run goes on for its 20 s, and a lane that was cut off in its last 10 s
// waits for the next one. 40 s are two runs.
const busy = await lostCall(0, 0, 50, 40);
for (const [i, of] of ["how many of 40 took over 3 s", "mean", "longest"].entries()) check(`one call lost at each second of 40, commits without a pause: ${of}`, busy[i]!, [22, 5.75, 13.5][i]!);

// A call may carry 1 MiB of keys. Its lane waits here for its next one, and the call itself, which has not settled, is needed no more.
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
const { call } = GidxSource.prototype;
const made: Array<WeakRef<object>> = [];
GidxSource.prototype.call = function (this: GidxSource, ...a) {
  const c = call.apply(this, a);
  if (c) made.push(new WeakRef(c));
  return c;
};
const kept = await world({ does: () => HANG }, async (w) => {
  w.commit(1);
  await w.until(INDEX_SENDER.firstMs + 100);
  gc();
  if (made.length !== 1) throw new Error(`${made.length} calls`);
  return made.filter((c) => c.deref()).length;
});
GidxSource.prototype.call = call;
check("a call that was given up: still in memory", kept, 0);
if (failed) throw new Error(`${failed} checks failed`);
