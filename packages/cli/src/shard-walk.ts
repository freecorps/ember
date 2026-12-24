// A paced, resumable walk over every shard of an environment: what `.due()` (due.ts, docs/design/due-indexes.md §6.1) and
// the builds of global indexes (global-indexes.ts, docs/design/routing.md §3.7) have in common. What a shard is asked, and
// what the registry keeps, is the caller's.

import { createHash } from "node:crypto";
import { compareCodePoints } from "@freecorps/ember-server";
import { AdminApiError } from "./shards.ts";

/** Calls in flight at once: a shard that hangs holds one of them, not the walk. */
const IN_FLIGHT = 100;
/** A walk whose first shards all fail stops after this many: what fails them is not theirs alone. */
const ALL_FAILED = 100;
/** The names of shards still to ask that the registry keeps. */
export const FAILED_KEPT = 500;
/** The progress is printed and recorded once per this many seconds' worth of shards. */
const REPORT_S = 10;
/** The waits before the walk asks again the shards that could not be reached or ran an older version. */
const RETRY_MS = [2_000, 5_000, 15_000];
/** Then the wait between two rounds of the shards that were `working` and are not done. */
const WORKING_MS = 15_000;
/** How long the walk waits for the deployed version to answer (route propagation). */
const LIVE_MS = 60_000;

type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Why a shard is not done. `old`: the version that answered is not the deployed one. `refused`: the shard serves nothing
 * until its data or schema is fixed. `working`: it is doing what it was asked, and says so until it ends.
 */
export type NotDone = { error: string; old?: true; refused?: true; working?: true };

/** The catalog's names up to a walk's cursor, without `global:main`. */
export type SeenShards = { n: number; digest: string };
/**
 * How far a walk that did not finish went: every shard up to `after` is done, except `failed`. It holds only while the
 * catalog has the very same names up to there (`seen`): one that is new among them was never asked.
 */
export type WalkProgress = { after: string | null; failed: string[]; seen: SeenShards | null };

export interface ShardWalk {
  /** How the lines of `log` begin, and their two verbs ("due indexes", "arming", "armed"). */
  label: string;
  doing: string;
  done: string;
  /** `global:main`'s own answer (`untilLive`); the walk asks it again only if it is not done. */
  main: NotDone | null;
  /** Null: the shard is done. */
  ask(shard: string): Promise<NotDone | null>;
  /** Every shard of the environment. */
  catalog(): Promise<string[]>;
  /** Why that list may miss shards ([]: it is complete). Then no progress is kept. */
  problems?(): Promise<string[]>;
  /** Where a walk that stopped goes on from. */
  from?: WalkProgress | null;
  rate: number;
  /** The progress to keep: about every `REPORT_S` seconds, and once at the end, also when the walk throws. */
  save?(p: WalkProgress): Promise<void>;
  /** How long to ask again the shards that were `working`, once the others were. */
  workingMs?: number;
  /** Asked with every report and before every round of retries: why the walk is of no use any more. */
  overtaken?(): Promise<string | null>;
  sleep?: Sleep;
  now?: () => number;
  log?: (line: string) => void;
}

export type ShardWalkReport = {
  /** Shards that are not done. */
  failed: Array<{ shard: string; error: string }>;
  /** Why the walk ended before its last shard. */
  stopped?: string;
  /** Why the shard catalog may miss shards. */
  incomplete?: string[];
};

/**
 * `global:main`'s own answer, once the deployed version gives it, so no other shard is woken for nothing. The token is
 * uploaded with the version, so a refused one is waited for too.
 */
export async function untilLive(ask: ShardWalk["ask"], sleep: Sleep = realSleep): Promise<NotDone | null> {
  for (let waited = 0, wait = 500; ; waited += wait, wait = Math.min(wait * 2, 10_000)) {
    let why: Error | null = null;
    try {
      const r = await ask("global:main");
      if (!r?.old) return r;
      why = new Error(`global:main: ${r.error}`);
    } catch (e) {
      // What is not the endpoint's own answer is the caller's bug, or its decision to stop.
      why = e as Error;
      if (!(e instanceof AdminApiError)) throw e;
    }
    if (waited >= LIVE_MS) throw why;
    await sleep(wait);
  }
}

/** The first `rate` items at once, the next ones a second later...: at most `IN_FLIGHT` running. `run` answers false to stop. */
async function paced(items: readonly string[], rate: number, run: (item: string, i: number) => Promise<boolean>, t: { sleep: (ms: number) => Promise<void>; now: () => number }): Promise<void> {
  let next = 0;
  let stop = false;
  let failure: { e: unknown } | null = null;
  let since = t.now();
  let second: Promise<void> = Promise.resolve();
  const worker = async () => {
    while (!stop && next < items.length) {
      const i = next++;
      if (i > 0 && i % rate === 0) {
        second = second.then(async () => {
          await t.sleep(Math.max(0, 1_000 - (t.now() - since)));
          since = t.now();
        });
      }
      await second;
      if (stop) return;
      try {
        if (!(await run(items[i]!, i))) stop = true;
      } catch (e) {
        failure ??= { e };
        stop = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(rate, IN_FLIGHT, items.length) }, worker));
  if (failure) throw (failure as { e: unknown }).e;
}

/**
 * The progress worth keeping: at most `cap` names. With more shards to ask again, the walk goes on from the last one
 * whose name fits. `global:main` is left out: every walk asks it first.
 */
export function keptProgress(after: string | null, failed: Iterable<string>, cap = FAILED_KEPT): Pick<WalkProgress, "after" | "failed"> {
  const left = [...failed].filter((s) => s !== "global:main" && after !== null && compareCodePoints(s, after) <= 0).sort(compareCodePoints);
  return left.length <= cap ? { after, failed: left } : { after: left[cap - 1]!, failed: left.slice(0, cap) };
}

const seenUpTo = (names: Iterable<string>, after: string): SeenShards => {
  const upTo = [...names].filter((s) => compareCodePoints(s, after) <= 0).sort(compareCodePoints);
  return { n: upTo.length, digest: createHash("sha256").update(JSON.stringify(upTo)).digest("hex") };
};
/** `seen` of a stored progress; null: it is not there, as in one that an older CLI wrote. */
export function seenIn(x: unknown): SeenShards | null {
  const { n, digest } = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
  return typeof n === "number" && typeof digest === "string" ? { n, digest } : null;
}

/** Asks every shard but `global:main`, `rate` a second, then again those that are not done. */
export async function walkShards(o: ShardWalk): Promise<ShardWalkReport> {
  const sleep = o.sleep ?? realSleep;
  const now = o.now ?? Date.now;
  const rate = Math.max(1, Math.floor(o.rate));
  const problems = o.problems ?? (async () => []);
  const [listed, incomplete] = await Promise.all([o.catalog(), problems()]);
  const all = listed.filter((s) => s !== "global:main").sort(compareCodePoints);
  const known = new Set(all);
  const failed = new Map<string, NotDone>();
  /** Shards that were at work once: any other answer of theirs is one of the moment. */
  const worked = new Set<string>();
  let stopped: string | undefined;
  let finished = 0;
  const settle = (shard: string, r: NotDone | null) => {
    if (r?.working) worked.add(shard);
    if (r) return void failed.set(shard, r);
    failed.delete(shard);
    finished++;
  };
  const ask = async (shard: string) => settle(shard, await o.ask(shard));
  const overtaken = async () => (stopped ??= (await o.overtaken?.()) ?? undefined) !== undefined;
  settle("global:main", o.main);

  let after = o.from?.after ?? null;
  if (after !== null) {
    const now = seenUpTo(known, after);
    if (now.n !== o.from!.seen?.n || now.digest !== o.from!.seen.digest) {
      o.log?.(`  ${o.label}: the shards up to where the last walk stopped are not the same ones any more: starting from the first`);
      after = null;
    }
  }
  const left = after === null ? all : all.filter((s) => compareCodePoints(s, after!) > 0);
  // A shard deleted since is not asked again.
  const before = after === null ? [] : (o.from?.failed ?? []).filter((s) => known.has(s) && compareCodePoints(s, after!) <= 0);
  for (const s of before) failed.set(s, { error: "not asked again yet" });

  let saving: Promise<void> = Promise.resolve();
  let unsaved: Error | null = null;
  /** The list of the end could not be read: what was created below the cursor is unknown. */
  let unread = false;
  const save = () => {
    if (!o.save || incomplete.length || unread) return;
    const kept = keptProgress(after, failed.keys());
    const p = { ...kept, seen: kept.after === null ? null : seenUpTo(known, kept.after) };
    saving = saving.then(() => o.save!(p)).then(() => void (unsaved = null), (e: unknown) => void (unsaved = e as Error));
  };
  try {
    const queue = [...left, ...before];
    if (queue.length > rate) o.log?.(`  ${o.label}: ${o.doing} ${queue.length} shards, about ${Math.ceil(queue.length / rate)} s at ${rate}/s`);
    // `after` moves over the shards answered so far without a gap: those after one still in flight are asked again.
    const answered = new Set<number>();
    let gapless = 0;
    let n = 0;
    /** The failures that count for the stop: a shard on the older version, or at work, is waited for: it says nothing. */
    let down = 0;
    const finishedAtStart = finished;
    await paced(queue, rate, async (shard, i) => {
      await ask(shard);
      n++;
      const f = failed.get(shard);
      if (f && !f.old && !f.working) down++;
      answered.add(i);
      while (answered.delete(gapless)) if (gapless++ < left.length) after = left[gapless - 1]!;
      if (n % (rate * REPORT_S) === 0 && n < queue.length) {
        o.log?.(`  ${o.label}: ${n} of ${queue.length} shards asked${failed.size ? `, ${failed.size} not ${o.done}` : ""}`);
        save();
        if (await overtaken()) return false;
      }
      if (down < ALL_FAILED || finished > finishedAtStart) return true;
      stopped ??= `none of the first ${n} shards asked was ${o.done}`;
      return false;
    }, { sleep, now });
    if (!stopped) {
      // Shards created meanwhile: some may still have booted the version before.
      unread = true;
      const later = (await o.catalog()).filter((s) => s !== "global:main" && !known.has(s));
      unread = false;
      for (const s of later) {
        known.add(s);
        failed.set(s, { error: "not asked yet" });
      }
      await paced(later, rate, async (s) => (await ask(s), true), { sleep, now });
      const until = now() + (o.workingMs ?? 0);
      for (let round = 0; ; round++) {
        // A refusal is the shard's answer: asking again changes nothing until a deploy or its data does.
        const last = round >= RETRY_MS.length;
        const again = [...failed].flatMap(([s, f]) => (f.refused || (last && !worked.has(s)) ? [] : [s]));
        if (!again.length || (last && now() >= until)) break;
        await sleep(RETRY_MS[round] ?? WORKING_MS);
        if (await overtaken()) break;
        await paced(again, rate, async (s) => (await ask(s), true), { sleep, now });
      }
      if (!incomplete.length) incomplete.push(...(await problems()));
    }
  } finally {
    save();
    await saving;
    if (unsaved) o.log?.(`  warning: ${o.label}: the walk's progress could not be recorded (${(unsaved as Error).message})`);
  }
  return {
    failed: [...failed].map(([shard, f]) => ({ shard, error: f.error })).sort((a, b) => compareCodePoints(a.shard, b.shard)),
    ...(stopped === undefined ? {} : { stopped }),
    ...(incomplete.length ? { incomplete } : {}),
  };
}
