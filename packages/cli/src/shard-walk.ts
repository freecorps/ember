// A paced, resumable walk over every shard of an environment: what `.due()` (due.ts, docs/design/due-indexes.md §6.1) and
// the builds of global indexes (global-indexes.ts, docs/design/routing.md §3.7) have in common. What a shard is asked, and
// what the registry keeps, is the caller's.

import { createHash } from "node:crypto";
import { compareCodePoints, partitionOf } from "@freecorps/ember-server";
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

/** Names per digest of `SeenShards`, about, and the most digests: what the registry keeps of 1M shards is 32 KB. */
const GROUP = 32;
const GROUPS = 2_048;
/** The characters of one digest: 96 bits. */
const DIGEST = 16;
/** The catalog's names up to a walk's cursor, without `global:main`: a digest of each group, one after the other. A name's group is its hash's. */
export type SeenShards = string;
/**
 * How far a walk that did not finish went: every shard up to `after` is done, except `failed`. It holds for the groups that
 * have the very same names up to there (`seen`): one that is new in a group was never asked, and nobody can say which it is.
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
 * The progress worth keeping: at most `cap` names. `rest`: the others, whose groups have to count as changed. The cursor stays:
 * the shards that failed are asked last, so a walk that went back to them and was cut each time would never end. While more than
 * `cap` go on failing, their groups are asked again by each run, so runs that are cut short may advance no more until some are repaired.
 * `global:main` is left out: every walk asks it first.
 */
export function keptProgress(after: string | null, failed: Iterable<string>, cap = FAILED_KEPT): Pick<WalkProgress, "after" | "failed"> & { rest: string[] } {
  const left = [...failed].filter((s) => s !== "global:main" && after !== null && compareCodePoints(s, after) <= 0).sort(compareCodePoints);
  return { after, failed: left.slice(0, cap), rest: left.slice(cap) };
}

const upTo = (names: Iterable<string>, after: string) => [...names].filter((s) => compareCodePoints(s, after) <= 0).sort(compareCodePoints);
const digestsOf = (names: readonly string[], groups = Math.min(GROUPS, Math.ceil(names.length / GROUP) || 1)): SeenShards => {
  const by = Array.from({ length: groups }, (): string[] => []);
  for (const s of names) by[partitionOf(s, groups)]!.push(s);
  return by.map((g) => createHash("sha256").update(JSON.stringify(g)).digest("base64url").slice(0, DIGEST)).join("");
};
/** `seen` without the groups of `names`: no group has this digest, so the next walk asks for theirs again. */
const without = (seen: SeenShards, names: Iterable<string>): SeenShards => {
  const by = seen.match(new RegExp(`.{${DIGEST}}`, "g"))!;
  for (const s of names) by[partitionOf(s, by.length)] = ".".repeat(DIGEST);
  return by.join("");
};
/** `seen` of a stored progress; null: it is not there, as in one that another version of the CLI wrote. */
export const seenIn = (x: unknown): SeenShards | null => (typeof x === "string" && x.length > 0 && x.length % DIGEST === 0 ? x : null);
/** Of `names` (sorted), those whose group is not what it was: a name is new in it, or gone. */
const changedSince = (seen: SeenShards | null, names: readonly string[]): string[] => {
  if (seenIn(seen) === null) return [...names];
  const groups = seen!.length / DIGEST;
  const now = digestsOf(names, groups);
  const same = (g: number) => now.slice(g * DIGEST, (g + 1) * DIGEST) === seen!.slice(g * DIGEST, (g + 1) * DIGEST);
  return names.filter((s) => !same(partitionOf(s, groups)));
};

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
  const passed = after === null ? [] : upTo(known, after);
  const again = after === null ? [] : changedSince(o.from!.seen, passed);
  if (again.length) o.log?.(`  ${o.label}: the shards up to where the last walk stopped are not the same ones any more: ${again.length < passed.length ? `asking ${again.length} of those ${passed.length} again` : "starting from the first"}`);
  if (again.length === passed.length) after = null;
  const left = after === null ? all : all.filter((s) => compareCodePoints(s, after!) > 0);
  // A shard deleted since is not asked again.
  const before = after === null ? [] : [...new Set((o.from?.failed ?? []).filter((s) => known.has(s) && compareCodePoints(s, after!) <= 0))];
  const changed = after === null ? [] : again.filter((s) => !before.includes(s));
  for (const s of [...before, ...changed]) failed.set(s, { error: "not asked again yet" });
  /** Of `changed`, those that did not answer yet: their groups are kept as changed, not their names, which may be more than fit. */
  const pending = new Set(changed);

  let saving: Promise<void> = Promise.resolve();
  let unsaved: Error | null = null;
  /** The list of the end could not be read: what was created below the cursor is unknown. */
  let unread = false;
  const save = () => {
    if (!o.save || incomplete.length || unread) return;
    const { rest, ...kept } = keptProgress(after, [...failed.keys()].filter((s) => !pending.has(s)));
    const owed = [...pending, ...rest];
    // In the same groups as before while some of them are owed: in others their names would be among many more.
    const before = o.from?.seen ?? null;
    const groups = owed.length && seenIn(before) !== null ? before!.length / DIGEST : undefined;
    const p = { ...kept, seen: kept.after === null ? null : without(digestsOf(upTo(known, kept.after), groups), owed) };
    saving = saving.then(() => o.save!(p)).then(() => void (unsaved = null), (e: unknown) => void (unsaved = e as Error));
  };
  try {
    // `changed` first: a walk that is stopped again must not find more of them than this one did. Those that failed before last: many of
    // them in a row would look like a version that no shard answers under.
    const queue = [...changed, ...left, ...before];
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
      pending.delete(shard);
      n++;
      const f = failed.get(shard);
      if (f && !f.old && !f.working) down++;
      answered.add(i);
      while (answered.delete(gapless)) if (gapless++ >= changed.length && gapless <= changed.length + left.length) after = left[gapless - 1 - changed.length]!;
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
