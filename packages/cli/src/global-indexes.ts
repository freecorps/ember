// The builds of global indexes (docs/design/routing.md §3.7, #248 slice 2c): the numbers the registry gives, what the CLI
// tells the index buckets, and the walk that ends with `ready`. `ember deploy` and `ember index` are its callers.
//
// The order is what keeps an answer from being wrongly complete: a number is taken, announced to every bucket, and only
// then named by a version; and before a version without the index takes traffic, its removal is recorded and `ready` taken
// back. The registry keeps, for each index, the last number of a build and of a removal, and what the buckets answered.

import { createHash } from "node:crypto";
import type { CfClient } from "./deploy/cf.ts";
import { DeployLease, leaseArgs, LEASED } from "./deploy-lease.ts";
import type { RegistryExec } from "./directory-registry.ts";
import { type Deployment, deploymentsBackTo } from "./directory-losses.ts";
import { environmentShards } from "./due.ts";
import { FAILED_KEPT, type NotDone, type ShardWalkReport, untilLive, type WalkProgress, walkShards } from "./shard-walk.ts";
import { AdminApiError, adminRequest, type AdminTarget } from "./shards.ts";

type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise<void>((r) => setTimeout(r, ms));

/** An index as `globalIndexesOf` names it: `id` is its identity in the buckets and the registry. */
export type IndexRef = { id: string; name: string };
export type IndexBuild = IndexRef & { build: number };

// ------------------------------------------------------------------ the registry

export type BuildRecord = IndexRef & {
  /** The last number given to a build, and to a removal; 0: none. */
  build: number;
  removed: number;
  /** The removal every bucket was told of, and deletes; below `removed`: an index the schema lost still has entries. */
  erased: number;
  /** The build every bucket took as `ready`; 0: none. */
  ready: number;
  /** What the buckets answered to the announcement of `build` (`incsDigest`); null: it did not end. */
  incs: string | null;
  /** The check value of the directory secret `ready` was given with. */
  check: string | null;
  /**
   * Cloudflare's id of the deployment up to which every version in service is known to have named `build`: the one that began
   * it (`recordLive`), then the one of the last look (`walkBuilds`). Null: not recorded, so nobody can say.
   */
  liveSince: string | null;
  /** The walk of `build` that did not end; once it is `ready`: `failed` are the shards an operator accepted as missing. */
  walk: WalkProgress | null;
};

export async function readBuilds(exec: RegistryExec, project: string, env: string): Promise<Map<string, BuildRecord>> {
  const rows = await exec("SELECT * FROM gidx_builds WHERE project = ? AND env = ? ORDER BY index_id", project, env);
  return new Map(rows.map((r) => {
    const id = String(r.index_id);
    const w = r.walk === null ? null : (JSON.parse(String(r.walk)) as WalkProgress);
    return [id, { id, name: String(r.name), build: Number(r.build), removed: Number(r.removed), erased: Number(r.erased), ready: Number(r.ready), incs: r.incs as string | null, check: r.secret_check as string | null, liveSince: r.live_since as string | null, walk: w }];
  }));
}

/**
 * The next number of `index` for a build or a removal, in one statement: above every number it had and `above`, and not
 * below D1's clock in seconds, so a registry restored from a backup gives none twice. Only the lock's holder gets one.
 */
async function takeNumber(exec: RegistryExec, lease: DeployLease, index: IndexRef, kind: "build" | "removed", above: number): Promise<number> {
  const [r] = await exec(
    `INSERT INTO gidx_builds (project, env, index_id, name, ${kind}) SELECT ?, ?, ?, ?, MAX(? + 1, unixepoch()) WHERE ${LEASED}
     ON CONFLICT (project, env, index_id) DO UPDATE SET name = excluded.name, ${kind} = MAX(gidx_builds.build + 1, gidx_builds.removed + 1, excluded.${kind}), ready = 0, incs = NULL, secret_check = NULL, live_since = NULL, walk = NULL
     RETURNING ${kind} AS n, removed`,
    lease.project, lease.env, index.id, index.name, above, ...leaseArgs(lease),
  );
  // The lock is over: `renew` says so.
  if (!r) await lease.renew();
  if (!r) throw new Error(`internal: the registry gave no number to ${index.name}`);
  return Number(r.n);
}

/**
 * Records that a version without `index` is about to take traffic (a removal, a rollback), before anything else is done for
 * it: whatever adds the index later has a higher number, also if this deploy fails. The answer is what `removeIndexes` takes.
 */
export const recordRemoval = (exec: RegistryExec, lease: DeployLease, index: IndexRef): Promise<number> => takeNumber(exec, lease, index, "removed", 0);

/** Records that every version in service up to `deployment` named `builds`: the one they went live with, or one the caller looked up to. */
export async function recordLive(exec: RegistryExec, lease: DeployLease, builds: readonly IndexBuild[], deployment: string): Promise<void> {
  for (const b of builds)
    await exec(`UPDATE gidx_builds SET live_since = ? WHERE project = ? AND env = ? AND index_id = ? AND build = ? AND ${LEASED}`, deployment, lease.project, lease.env, b.id, b.build, ...leaseArgs(lease));
  await lease.renew();
}

// ------------------------------------------------------------------ the buckets

/** What a bucket says of an index (runtime `inspect`): `holding`: shards that said more is coming; `shed`: not complete before then. */
export type BucketIndex = { build: number; ready: number; since: number; check: string | null; shed: number; holding: string[] };
type BucketAnswer = { b: number; answers: Array<boolean | { inc: string; least: number } | BucketIndex | null>; busy: boolean };
type BucketsPage = { n: number; incarnation: string; check: string | null; indexes: IndexRef[]; buckets: Array<BucketAnswer | { b: number; error: string }>; next: number | null };
/** The operations of `POST directory/buckets` for the buckets `from` to `to - 1` (runtime index-admin.ts). */
type PageOps = (from: number, to: number) => Array<Record<string, unknown>>;

/** Buckets per call (the runtime's `GIDX_BUCKETS_PAGE`), and calls at once. */
const PAGE = 64;
const PAGES_AT_ONCE = 4;
/** The waits before the buckets that did not answer are asked again. */
const BUCKET_RETRY_MS = [1_000, 4_000, 10_000];
/** Longer than the runtime gives one bucket (10 s). */
const BUCKETS_TIMEOUT_MS = 30_000;

export interface BucketCaller {
  target: AdminTarget;
  sleep?: Sleep;
}

/** What every bucket answered, and those that did not, after `BUCKET_RETRY_MS`; `error` is the first one's. */
type AllBuckets = { n: number; check: string | null; /** Of the version that answered. */ indexes: IndexRef[]; answers: Map<number, BucketAnswer>; missed: number[]; error: string | null };

/** The buckets are not the same ones any more: nothing of what was asked can be put together. */
class LayoutChanged extends Error {}

/** An answer of the endpoint's own (no layout, not open, no secret, a wrong token) is the same for every bucket. */
const final = (e: unknown) => e instanceof LayoutChanged || (e instanceof AdminApiError && e.status >= 400 && e.status < 500 && e.status !== 429);

/** The same operations in every index bucket. Each can be sent again, so a bucket that did not answer is asked again. */
async function everyBucket(o: BucketCaller, ops: PageOps): Promise<AllBuckets> {
  const sleep = o.sleep ?? realSleep;
  const answers = new Map<number, BucketAnswer>();
  const errors = new Map<number, string>();
  let layout: Pick<BucketsPage, "n" | "incarnation" | "check" | "indexes"> | null = null;
  const page = async (from: number, limit: number) => {
    const r = await adminRequest<BucketsPage>({ timeoutMs: BUCKETS_TIMEOUT_MS, ...o.target }, "POST", "/api/_ember/directory/buckets", { from, limit, ops: ops(from, from + limit) });
    layout ??= r;
    if (r.n !== layout.n || r.incarnation !== layout.incarnation || r.check !== layout.check) throw new LayoutChanged("the index buckets' layout or secret changed while they were asked: another deploy went live; run the command again");
    for (const a of r.buckets) {
      if ("error" in a) errors.set(a.b, a.error);
      else {
        answers.set(a.b, a);
        errors.delete(a.b);
      }
    }
  };
  /** The page as a whole did not answer: each of its buckets may have done it all the same. */
  const tried = (from: number, limit: number) => page(from, limit).catch((e: unknown) => {
    if (final(e)) throw e;
    for (let b = from; b < from + limit; b++) if (!answers.has(b)) errors.set(b, (e as Error).message);
  });
  // The number of buckets is the Worker's to say.
  const count = async (attempt = 0): Promise<number> => {
    try {
      return (await adminRequest<BucketsPage>(o.target, "POST", "/api/_ember/directory/buckets", { from: 0, limit: 1, ops: [] })).n;
    } catch (e) {
      if (final(e) || attempt === BUCKET_RETRY_MS.length) throw e;
      await sleep(BUCKET_RETRY_MS[attempt]!);
      return count(attempt + 1);
    }
  };
  const n = await count();
  const each = async (spans: Array<[from: number, limit: number]>) => {
    let next = 0;
    await Promise.all(Array.from({ length: PAGES_AT_ONCE }, async () => {
      while (next < spans.length) await tried(...spans[next++]!);
    }));
  };
  await each(Array.from({ length: Math.ceil(n / PAGE) }, (_, i) => [i * PAGE, Math.min(PAGE, n - i * PAGE)]));
  for (const ms of BUCKET_RETRY_MS) {
    if (!errors.size) break;
    await sleep(ms);
    // Of each page, from the first bucket that did not answer to the last.
    const spans = new Map<number, [number, number]>();
    for (const b of [...errors.keys()].sort((x, y) => x - y)) {
      const s = spans.get(Math.floor(b / PAGE));
      spans.set(Math.floor(b / PAGE), s ? [s[0], b - s[0] + 1] : [b, 1]);
    }
    await each([...spans.values()]);
  }
  const missed = [...errors.keys()].sort((x, y) => x - y);
  return { n, check: (layout as BucketsPage | null)?.check ?? null, indexes: (layout as BucketsPage | null)?.indexes ?? [], answers, missed, error: missed.length ? errors.get(missed[0]!)! : null };
}

const shown = (missed: readonly number[]) => `${missed.slice(0, 8).join(", ")}${missed.length > 8 ? ` and ${missed.length - 8} more` : ""}`;
const missing = (r: AllBuckets) => new Error(`${r.missed.length} of ${r.n} index buckets did not answer (${shown(r.missed)}): ${r.error}`);

/** One value for every bucket's `inc` of an index: a walk that another machine goes on with compares it. */
export const incsDigest = (incs: readonly string[]) => createHash("sha256").update(incs.join("\n")).digest("hex");

/** What the buckets said of a build: their `inc`s, in the order of the buckets, and the highest build one of them knows. */
export type Announced = { incs: string[]; least: number };

/** Tells every bucket the builds. */
export async function announce(o: BucketCaller, builds: ReadonlyArray<IndexBuild & { since: number }>): Promise<Announced[]> {
  const r = await everyBucket(o, () => builds.map(({ id, build, since }) => ({ op: "announce", index: id, build, since })));
  if (r.missed.length) throw missing(r);
  return builds.map((_, i) => {
    const all = Array.from({ length: r.n }, (_, b) => r.answers.get(b)!.answers[i] as { inc: string; least: number });
    return { incs: all.map((a) => a.inc), least: all.reduce((m, a) => Math.max(m, a.least), 0) };
  });
}

/**
 * A new build of each index: its number, announced to every bucket, before a version names it. A bucket or a shard that
 * knows a higher number (`above`; the registry went back) makes it a higher one.
 */
export async function startBuilds(o: BucketCaller & { exec: RegistryExec; lease: DeployLease; indexes: ReadonlyArray<IndexRef & { above?: number }> }): Promise<IndexBuild[]> {
  const out: IndexBuild[] = [];
  let left = o.indexes.map(({ id, name, above }) => ({ id, name, above: above ?? 0 }));
  for (let attempt = 0; left.length; attempt++) {
    if (attempt === 3) throw new Error(`the index buckets keep naming a later build of ${left.map((i) => i.name).join(", ")}: another deploy is under way; run the command again`);
    const builds = [];
    for (const i of left) builds.push({ id: i.id, name: i.name, build: await takeNumber(o.exec, o.lease, i, "build", i.above), since: 0 });
    const records = await readBuilds(o.exec, o.lease.project, o.lease.env);
    for (const b of builds) b.since = records.get(b.id)!.removed + 1;
    const said = await announce(o, builds);
    const again: typeof left = [];
    for (const [i, { id, name, build }] of builds.entries()) {
      if (said[i]!.least > build) again.push({ id, name, above: said[i]!.least });
      else {
        const [kept] = await o.exec(`UPDATE gidx_builds SET incs = ? WHERE project = ? AND env = ? AND index_id = ? AND build = ? AND removed < build AND ${LEASED} RETURNING 1 AS ok`, incsDigest(said[i]!.incs), o.lease.project, o.lease.env, id, build, ...leaseArgs(o.lease));
        if (!kept) await o.lease.renew();
        out.push({ id, name, build });
      }
    }
    left = again;
  }
  return out;
}

/** `ready` in every bucket, for the walk that began with `said`. `lost`: a bucket that is not the one it was, or took `ready` back. */
export async function giveReady(o: BucketCaller, builds: readonly IndexBuild[], said: readonly Announced[]): Promise<{ lost: IndexBuild | null; missing: string | null; check: string | null }> {
  const r = await everyBucket(o, (a, z) => builds.map((b, i) => ({ op: "ready", index: b.id, build: b.build, incs: said[i]!.incs.slice(a, z) })));
  const lost = builds.find((_, i) => [...r.answers.values()].some((x) => x.answers[i] !== true)) ?? null;
  return { lost, missing: r.missed.length ? missing(r).message : null, check: r.check };
}

export type Removal = { id: string; upTo: number };

/**
 * Takes `ready` back in every bucket, for removals recorded under `lease`. The buckets that did not answer (`missed`) may
 * still call the index complete. `later`: the indexes of which a bucket knows a build after the removal, and kept its
 * `ready`: another deploy went past this one, whose lock is over.
 */
export async function withdrawReady(o: BucketCaller & { lease: DeployLease }, removals: readonly Removal[]): Promise<{ missed: number[]; error: string | null; later: string[] }> {
  if (!removals.length) return { missed: [], error: null, later: [] };
  await o.lease.renew();
  const { missed, error, answers } = await everyBucket(o, () => removals.map(({ id, upTo }) => ({ op: "withdraw", index: id, upTo })));
  return { missed, error, later: removals.filter((_, i) => [...answers.values()].some((a) => a.answers[i] !== true)).map((x) => x.id) };
}

/** Deletes the indexes up to the numbers of their removals, once no version with them is in service. */
export async function removeIndexes(o: BucketCaller, removals: readonly Removal[]): Promise<{ missed: number[]; error: string | null; busy: boolean }> {
  if (!removals.length) return { missed: [], error: null, busy: false };
  const r = await everyBucket(o, () => removals.map(({ id, upTo }) => ({ op: "remove", index: id, upTo })));
  return { missed: r.missed, error: r.error, busy: [...r.answers.values()].some((a) => a.busy) };
}

/** What every bucket says of `ids`, writing nothing. `at`: of a bucket that answered, one entry per id. */
export async function inspectBuckets(o: BucketCaller, ids: readonly string[]): Promise<{ n: number; check: string | null; indexes: IndexRef[]; missed: number[]; error: string | null; at: Array<Array<BucketIndex | null>> }> {
  const r = await everyBucket(o, () => ids.map((index) => ({ op: "inspect", index })));
  return { n: r.n, check: r.check, indexes: r.indexes, missed: r.missed, error: r.error, at: [...r.answers.values()].map((a) => a.answers as Array<BucketIndex | null>) };
}

/** Makes every bucket forget `shard` (§3.8). `had`: the buckets that knew it. */
export async function forgetInBuckets(o: BucketCaller, shard: string): Promise<{ had: number; missed: number[]; error: string | null }> {
  const r = await everyBucket(o, () => [{ op: "forget", shard }]);
  return { had: [...r.answers.values()].filter((a) => a.answers[0] === true).length, missed: r.missed, error: r.error };
}

/** The buckets that are still deleting what they were told to, or did not say. */
export async function erasingBuckets(o: BucketCaller): Promise<number> {
  const r = await everyBucket(o, () => []);
  return r.missed.length + [...r.answers.values()].filter((a) => a.busy).length;
}

// ------------------------------------------------------------------ what is live

/** The var with the build of each index id (runtime `buildsOf`). */
export const GIDX_VAR = "EMBER_GIDX";

/** A version, the builds its `EMBER_GIDX` names, and whether it has traffic now. */
export type ServedVersion = { id: string; builds: Record<string, number>; serving: boolean };
/**
 * `deployment`: Cloudflare's id of the one in service; going back to an earlier version makes a new one. `serving`: its versions. `versions`: for each
 * deployment asked for, what was in service since. Null: the list does not have it, so nobody can say. `doubts`: for each, why another
 * version may have been in service all the same (`gapIn`).
 */
export type Served = { deployment: string; serving: ServedVersion[]; versions: Array<ServedVersion[] | null>; doubts?: Array<string | null> };

/** A list without the deployment that it has to go back to. */
export const NOT_LISTED = "Cloudflare's list of deployments does not go back to its last build, or that deployment was deleted from it";

/**
 * Why a deployment may be missing in `range` (the newest first), or null. Anybody can delete one from Cloudflare's list once
 * another is in service, and nothing tells that it was there but what came after it: the version from before goes live a
 * second time, or an older one than was in service. Each has other causes too, and then costs a build that was not needed.
 */
function gapIn(range: readonly Deployment[], number: (version: string) => number | undefined): string | null {
  for (let i = range.length - 2; i >= 0; i--) {
    const [now, was] = [range[i]!, range[i + 1]!];
    const again = now.split === was.split;
    const newest = Math.max(...was.versions.map((v) => number(v) ?? -Infinity));
    const older = now.versions.find((v) => !was.versions.includes(v) && (number(v) ?? Infinity) < newest);
    if (again || older) return `the version ${(older ?? now.versions[0]!).slice(0, 8)} went live ${again ? "a second time" : "after a newer one"}, as after a rollback whose own deployment was deleted from Cloudflare's list`;
  }
  return null;
}

/**
 * What Cloudflare says was in service from each deployment of `since` on, down to a share of the traffic: the registry knows
 * only what this CLI deployed. By the deployment and not by its version, which may be in service more than once: a list
 * that ends after the first time would hide what came in between.
 */
export async function servedVersions(client: CfClient, worker: string, since: readonly string[]): Promise<Served> {
  const all = await deploymentsBackTo(client, worker, since);
  const first = since.map((id) => all.findIndex((x) => x.id === id));
  const range = all.slice(0, Math.max(0, ...first) + 1);
  const bad = range.findIndex((x) => !x.id || !x.versions.length || x.versions.includes(""));
  if (!range.length || bad >= 0) throw new Error(`${worker}: Cloudflare names no ${bad > 0 ? `version of the deployment ${all[bad]!.id ?? bad}` : "deployment in service, or no version of it"}`);
  const numbers = new Map<string, number>();
  const known = new Map(await Promise.all([...new Set(range.flatMap((x) => x.versions))].map(async (id): Promise<[string, ServedVersion]> => {
    const v = await client.call<{ number?: number; resources?: { bindings?: Array<{ name?: string; text?: string }> } }>("GET", `/workers/scripts/${worker}/versions/${id}`);
    const bindings = v?.resources?.bindings;
    if (!Array.isArray(bindings)) throw new Error(`version ${id} of ${worker}: no bindings in the answer`);
    if (typeof v.number === "number") numbers.set(id, v.number);
    const text = bindings.find((b) => b.name === GIDX_VAR)?.text;
    return [id, { id, builds: text ? (JSON.parse(text) as Record<string, number>) : {}, serving: all[0]!.versions.includes(id) }];
  })));
  return {
    deployment: all[0]!.id!, serving: [...known.values()].filter((v) => v.serving),
    versions: first.map((n) => (n < 0 ? null : [...known.values()].filter((v) => all.slice(0, n + 1).some((x) => x.versions.includes(v.id))))),
    doubts: first.map((n) => (n < 0 ? null : gapIn(all.slice(0, n + 1), (v) => numbers.get(v)))),
  };
}

// ------------------------------------------------------------------ the walk

/** `POST /api/_ember/directory/arm`'s answer (runtime `GidxArmAnswer`, redeclared). */
export type GidxArmAnswer = { shard: string; done: Record<string, number>; refused: { code: string; message: string } | null; blocked?: "layout_secret" | "directory_secret" | "not_open" };

export interface BuildRun extends BucketCaller {
  exec: RegistryExec;
  project: string;
  env: string;
  /** The builds the live version names. */
  builds: readonly IndexBuild[];
  /** `servedVersions`. */
  served(since: readonly string[]): Promise<Served>;
  /** Shards per second. */
  rate?: number;
  /** How long to wait, after every shard was asked, for those that are still sending their rows. */
  workingMs?: number;
  /** `ember index ready --accept-missing`: the shards that are not done keep nothing back. The registry keeps their names. */
  acceptMissing?: boolean;
  now?: () => number;
  log(line: string): void;
}

export type BuildOutcome =
  /** `accepted`: the shards that were not done (`acceptMissing`). */
  | { state: "ready"; shards: number; accepted?: ShardWalkReport["failed"] }
  /** To be run again: it goes on where it stopped, and asks again the shards whose names are among others than then. */
  | { state: "incomplete"; why: string; shards: number; report?: ShardWalkReport }
  /** The builds of `spent` can never be `ready`, and the registry says so: each needs a new one. */
  | { state: "restart"; why: string; spent: Spent[]; lookups?: string }
  /** Another deploy changed the index since, or an earlier run found that the build is spent. */
  | { state: "overtaken"; why: string; lookups?: string };

const WALK_RATE = 50;
const WORKING_WAIT_MS = 10 * 60_000;
const BLOCKED = {
  layout_secret: "global:main runs without the layout secret (EMBER_DIR_LAYOUT), although its catalog has moved to the buckets: it records nothing and its rows reach no global index",
  directory_secret: "the Worker has no EMBER_DIRECTORY_SECRET, so no shard can send its rows",
  not_open: "the shard's catalog is not open yet",
} as const;

/** Stops the walk from inside a shard's call: what it found is not that shard's alone. */
export class WalkStop extends Error {
  /** The build can never end: a shard is done with a later one of the index, `above`. */
  readonly later: { build: IndexBuild; above: number } | null;
  constructor(why: string, later: WalkStop["later"] = null) {
    super(why);
    this.later = later;
  }
}

/** Asks one shard to send its rows of `builds`. Null: it is done with each of them. */
export async function askShard(target: AdminTarget, builds: readonly IndexBuild[], shard: string): Promise<NotDone | null> {
  let a: GidxArmAnswer;
  try {
    a = await adminRequest<GidxArmAnswer>(target, "POST", "/api/_ember/directory/arm", { shard });
  } catch (e) {
    if (e instanceof AdminApiError && (e.status === 401 || e.status === 403)) throw e;
    return { error: (e as Error).message, ...(e instanceof AdminApiError && e.status === 404 ? { old: true as const } : {}) };
  }
  if (a.refused) return { error: `${a.refused.code}: ${a.refused.message.split("\n")[0]}`, refused: true };
  for (const b of builds) {
    const has = a.done[b.id];
    if (has !== undefined && has > b.build) throw new WalkStop(`${b.name}: ${shard} is done with the build ${has}, later than ${b.build}`, { build: b, above: has });
  }
  if (a.blocked === "layout_secret" || a.blocked === "directory_secret") throw new WalkStop(BLOCKED[a.blocked]);
  if (a.blocked) return { error: BLOCKED[a.blocked], working: true };
  const without = builds.filter((b) => a.done[b.id] === undefined);
  if (without.length) return { error: `still on a version without ${without.map((b) => b.name).join(", ")}`, old: true };
  const working = builds.filter((b) => a.done[b.id]! < b.build);
  return working.length ? { error: `still sending its rows of ${working.map((b) => b.name).join(", ")}`, working: true } : null;
}

/** `above`: the next build's number is higher. Null: a version without the index served, which was a removal that nobody recorded. */
type Spent = { index: string; build: number; above: number | null };
const spent = (b: IndexBuild, why: string, above = b.build): BuildOutcome => ({ state: "restart", why, spent: [{ index: b.id, build: b.build, above }] });

/**
 * Asks every shard for `builds` until each is done, then marks them `ready`. It goes on from what an earlier run recorded,
 * from any machine. A build that cannot end is spent in the registry too, so that no later run goes on with it. A version
 * without the index gets the number of a removal there: the buckets then refuse whatever was sent before it and comes late.
 */
export async function finishBuilds(o: BuildRun): Promise<BuildOutcome> {
  const r = await walkBuilds(o);
  // `live_since` stays, so that the next deploy finds the version that spent the build, and can say why it builds again.
  if (r.state === "restart")
    for (const { index, build, above } of r.spent) {
      const set = above === null ? "removed = MAX(build + 1, unixepoch()), ready = 0" : "build = MAX(build, ?)";
      await o.exec(`UPDATE gidx_builds SET ${set}, incs = NULL, walk = NULL WHERE project = ? AND env = ? AND index_id = ? AND build = ? AND removed < build`, ...(above === null ? [] : [above]), o.project, o.env, index, build);
    }
  if (r.state !== "restart" && r.state !== "overtaken") return r;
  const lookups = await withdrawRemoved(o);
  return lookups === null ? r : { ...r, lookups };
}

/**
 * A bucket that took `ready` for one of `o.builds`, before it was known that the build is spent, answers for it as long as a
 * version names it. So `ready` is taken back from those the registry has a later removal of; also when it was removed
 * earlier, since the run that recorded it may have been cut. No lock: a bucket that knows a later build does nothing.
 * The answer is what lookups say meanwhile, for the operator; null: there was no removal.
 */
async function withdrawRemoved(o: BuildRun): Promise<string | null> {
  const now = await readBuilds(o.exec, o.project, o.env);
  const gone = o.builds.map((b) => now.get(b.id)).filter((r, i) => r !== undefined && r.build === o.builds[i]!.build && r.removed > r.build) as BuildRecord[];
  if (!gone.length) return null;
  const stale = await everyBucket(o, () => gone.map((r) => ({ op: "withdraw", index: r.id, upTo: r.removed }))).then((r) => (r.missed.length ? missing(r) : null), (e: unknown) => e as Error);
  const names = gone.map((r) => r.name).join(", ");
  return stale
    ? `Lookups of ${names} may say until the next deploy that nobody has a key when somebody has, because not every index bucket could be told: ${stale.message}. Deploy again, or run this again to tell them`
    : `Lookups of ${names} are incomplete until the next deploy builds ${gone.length > 1 ? "them" : "it"} again`;
}

/**
 * `ready` is given under the deploy lock, and only if every version that had traffic since the builds began names them: a
 * deploy that was killed may still land after its lock was over, and somebody may go back to another version outside the
 * CLI, and only Cloudflare's own answer shows it. A shard that served a version without an index has dropped what it knew
 * of it. Once a version with the same build runs again, it says it is done as soon as it has sent the rows it has, or at
 * once if it has none, and the buckets never hear of the keys that went meanwhile. So only a new build repairs it.
 */
async function walkBuilds(o: BuildRun): Promise<BuildOutcome> {
  /** Why these builds are not the registry's any more; null: they are. */
  const overtaken = async (): Promise<string | null> => {
    const now = await readBuilds(o.exec, o.project, o.env);
    for (const b of o.builds) {
      const r = now.get(b.id);
      if (!r || r.build !== b.build) return `${b.name}: its build is ${r?.build ?? "not in the registry"} now, not ${b.build}`;
      if (r.removed > b.build) return `${b.name}: a version without it took the number ${r.removed} since the build ${b.build} began`;
    }
    return null;
  };
  const why = await overtaken();
  if (why) return { state: "overtaken", why };
  const records = await readBuilds(o.exec, o.project, o.env);
  const had = o.builds.map((b) => records.get(b.id)!);
  /** The deployment up to which every version in service is known to have named each build. */
  const since = had.map((r) => r.liveSince);
  /** Why the builds are spent; null: every version since `since` names them, and the next look begins at the one in service. */
  const look = async (): Promise<BuildOutcome | null> => {
    const asked = since.filter((x) => x !== null);
    let s = await o.served(asked);
    // The deploy was just now, and it may not be in the list yet.
    for (const ms of BUCKET_RETRY_MS) if (s.versions.includes(null)) s = (await (o.sleep ?? realSleep)(ms), await o.served(asked));
    const bad = o.builds.flatMap((b, i) => {
      const served = since[i] === null ? null : s.versions[asked.indexOf(since[i]!)]!;
      const v = served?.find((x) => x.builds[b.id] !== b.build);
      const doubt = since[i] === null ? "the registry has no deployment for it" : !served ? NOT_LISTED : (s.doubts?.[asked.indexOf(since[i]!)] ?? null);
      if (!v && doubt === null) return [];
      const why = !v
        ? `nobody can say whether a version without ${b.name} served since its build ${b.build} began: ${doubt}`
        : `the version ${v.id.slice(0, 8)} ${v.serving ? "serves" : "served"} traffic ${v.builds[b.id] === undefined ? `without ${b.name}` : `with the build ${v.builds[b.id]} of ${b.name}, not ${b.build}`}`;
      return [{ why, spent: { index: b.id, build: b.build, above: null } }];
    });
    if (bad.length) return { state: "restart", why: bad[0]!.why, spent: bad.map((x) => x.spent) };
    since.fill(s.deployment);
    return null;
  };
  // Before anything else can end this run: whatever else is wrong with a build, a version without the index comes first.
  const gap = await look();
  if (gap) return gap;

  // The same build once more, for the `inc`s: `ready` names each bucket's own. One that lost its data since, or whose
  // `ready` was taken back, answers another, and the shards that are done with this build would not send it their rows again.
  const said = await announce(o, o.builds.map((b, i) => ({ ...b, since: had[i]!.removed + 1 })));
  for (const [i, b] of o.builds.entries()) {
    if (said[i]!.least > b.build) return spent(b, `${b.name}: an index bucket knows a later build than ${b.build}`, said[i]!.least);
    if (incsDigest(said[i]!.incs) !== had[i]!.incs) return spent(b, `${b.name}: an index bucket is not the one that build ${b.build} was announced to, or the directory secret changed since`);
  }

  const done = new Set<string>();
  const ask = async (shard: string): Promise<NotDone | null> => {
    const r = await askShard(o.target, o.builds, shard);
    if (!r) done.add(shard);
    return r;
  };

  const record = (walk: WalkProgress | null, ready?: string | null) =>
    Promise.all(o.builds.map((b) => o.exec(`UPDATE gidx_builds SET live_since = ?, walk = ?${ready === undefined ? "" : ", ready = build, secret_check = ?"} WHERE project = ? AND env = ? AND index_id = ? AND build = ? AND removed < build`, since[0], walk && JSON.stringify(walk), ...(ready === undefined ? [] : [ready]), o.project, o.env, b.id, b.build)));
  // One walk covers all the builds, so its progress counts only when each of them has the same.
  const from = had.every((r) => JSON.stringify(r.walk) === JSON.stringify(had[0]!.walk)) ? had[0]!.walk : null;
  let report: ShardWalkReport;
  try {
    const main = await untilLive(ask, o.sleep);
    report = await walkShards({
      ...environmentShards(o), label: "global indexes", doing: "asking", done: "done", main, ask, from, overtaken,
      rate: o.rate ?? WALK_RATE, workingMs: o.workingMs ?? WORKING_WAIT_MS, save: async (p) => void (await record(p)), log: o.log,
      ...(o.sleep ? { sleep: o.sleep } : {}), ...(o.now ? { now: o.now } : {}),
    });
  } catch (e) {
    if (e instanceof WalkStop) {
      if (!e.later) return { state: "incomplete", why: e.message, shards: done.size };
      return (await look()) ?? spent(e.later.build, e.message, e.later.above);
    }
    throw e;
  }
  const after = await overtaken();
  if (after) return { state: "overtaken", why: after };
  const incomplete = (reason: string): BuildOutcome => ({ state: "incomplete", why: reason, shards: done.size, report });
  if (report.stopped !== undefined) return incomplete(report.stopped);
  if (report.incomplete) return incomplete(`the shard catalog may miss shards: ${report.incomplete.join("; ")}`);
  if (report.failed.length && !o.acceptMissing) return incomplete(`${report.failed.length} shard${report.failed.length === 1 ? " is" : "s are"} not done`);

  const lease = await DeployLease.acquire(o.exec, o.project, o.env, "index-ready", o.now);
  try {
    // Under the lock nobody records a removal or goes live, and what a killed deploy sent has landed or is seen by the next.
    const late = await overtaken();
    if (late) return { state: "overtaken", why: late };
    const last = await look();
    if (last) return last;
    await lease.renew();
    const { lost, missing: unanswered, check } = await giveReady(o, o.builds, said);
    if (lost) return spent(lost, `${lost.name}: an index bucket lost its data or had its \`ready\` taken back during the walk, or the directory secret changed`);
    if (unanswered !== null) return incomplete(unanswered);
    const { failed } = report;
    await record(failed.length ? { after: null, failed: failed.slice(0, FAILED_KEPT).map((f) => f.shard), seen: null } : null, check);
    return { state: "ready", shards: done.size, ...(failed.length ? { accepted: failed } : {}) };
  } finally {
    await lease.release();
  }
}
