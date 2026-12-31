// The builds of global indexes (docs/design/routing.md §3.7, #248 slice 2c): the numbers the registry gives, what the CLI
// tells the index buckets, and the walk that ends with `ready`. `ember deploy` and `ember index` are its callers. The builds
// of projections go by the same rules, in the same tables (#249, docs/design/projections.md §2).
//
// The order is what keeps an answer from being wrongly complete: a number is taken, announced to every bucket, and only
// then named by a version; and before a version without the index takes traffic, its removal is recorded and `ready` taken
// back. The registry keeps, for each index, the last number of a build and of a removal, and what the buckets answered.

import { createHash } from "node:crypto";
import { compareCodePoints, shardKindOf } from "@freecorps/ember-server";
import type { CfClient } from "./deploy/cf.ts";
import { DeployLease, leaseArgs, LEASED } from "./deploy-lease.ts";
import type { RegistryExec } from "./directory-registry.ts";
import { type Deployment, deploymentsBackTo } from "./directory-losses.ts";
import { environmentShards } from "./due.ts";
import { FAILED_KEPT, type NotDone, type ShardWalkReport, untilLive, type WalkProgress, walkShards } from "./shard-walk.ts";
import { AdminApiError, adminRequest, type AdminTarget } from "./shards.ts";

type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise<void>((r) => setTimeout(r, ms));

/** What a deploy sees of a projection's definition (server `ProjectionManifest`). `shard`: the kind of its shards; `to`: where it has a table. */
export type ProjectionRef = { version: number; shard: string; digest?: string; to?: string };
/** An index as `globalIndexesOf` names it, or a projection: `id` is its identity in the buckets and the registry. */
export type IndexRef = { id: string; name: string; projection?: ProjectionRef };
export type IndexBuild = IndexRef & { build: number };

/** What `refs` are, for the operator. */
export function nounOf(refs: ReadonlyArray<Pick<IndexRef, "projection">>): string {
  const some = refs.some((r) => r.projection);
  return !some ? "global indexes" : refs.every((r) => r.projection) ? "projections" : "global indexes and projections";
}
/** What the readers of `refs` get while they are not complete. */
export const incompleteText = (refs: ReadonlyArray<Pick<IndexRef, "projection">>): string =>
  ({ "global indexes": "a lookup that finds nobody says complete: false", projections: "every answer says complete: false" })[nounOf(refs)] ?? "a lookup that finds nobody, and every answer of a projection, says complete: false";
/** A projection's rows are in clear, so its builds have no check value. */
const checkOf = (r: Pick<IndexRef, "projection">, check: string | null) => (r.projection ? "" : check);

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
  /** The walk of `build` that did not end. */
  walk: WalkProgress | null;
  /** The shards that an operator accepted as missing from `build`: recorded before the first bucket is told, and as long as the build is. */
  accepted: string[];
  /** Those that the last `--accept-missing` listed, the only ones that can be accepted. Null: none did for this build. */
  offered: string[] | null;
  /** Of a projection: the `version` that `build` is of, and the digest of every `version` that was built here. */
  projection?: ProjectionRef & { shapes: Record<string, string> };
};

/** The most shards that can be accepted as missing: more is no list that anybody reads. */
export const ACCEPT_MAX = FAILED_KEPT;

export async function readBuilds(exec: RegistryExec, project: string, env: string): Promise<Map<string, BuildRecord>> {
  const rows = await exec("SELECT b.*, a.offered, a.accepted, p.shard AS proj_shard, p.version AS proj_version, p.shapes AS proj_shapes FROM gidx_builds b LEFT JOIN proj_versions p ON p.project = b.project AND p.env = b.env AND p.proj_id = b.index_id LEFT JOIN gidx_accepted a ON a.project = b.project AND a.env = b.env AND a.index_id = b.index_id AND a.build = b.build WHERE b.project = ? AND b.env = ? ORDER BY b.index_id", project, env);
  return new Map(rows.map((r) => {
    const id = String(r.index_id);
    const w = r.walk === null ? null : (JSON.parse(String(r.walk)) as WalkProgress);
    return [id, { id, name: String(r.name), build: Number(r.build), removed: Number(r.removed), erased: Number(r.erased), ready: Number(r.ready), incs: r.incs as string | null, check: r.secret_check as string | null, liveSince: r.live_since as string | null, walk: w, accepted: r.accepted ? (JSON.parse(String(r.accepted)) as string[]) : [], offered: r.offered ? (JSON.parse(String(r.offered)) as string[]) : null, ...(typeof r.proj_shard === "string" ? { projection: { version: Number(r.proj_version), shard: r.proj_shard, shapes: JSON.parse(String(r.proj_shapes)) as Record<string, string> } } : {}) }];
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

/** Which `version` the next build of a projection is of, before a bucket hears of that build: from then on, that number means this shape. */
async function recordVersion(exec: RegistryExec, lease: DeployLease, { id, projection: p }: IndexRef): Promise<void> {
  if (!p) return;
  await exec(
    `INSERT INTO proj_versions (project, env, proj_id, shard, version, shapes) SELECT ?, ?, ?, ?, ?, ? WHERE ${LEASED}
     ON CONFLICT (project, env, proj_id) DO UPDATE SET shard = excluded.shard, version = excluded.version, shapes = json_patch(shapes, excluded.shapes)`,
    lease.project, lease.env, id, p.shard, p.version, JSON.stringify({ [p.version]: p.digest ?? "" }), ...leaseArgs(lease),
  );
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

/** What an operator was shown (null: too many to), and nothing is accepted by it. */
async function recordOffer(o: Pick<BuildRun, "exec" | "project" | "env">, b: IndexBuild, shards: readonly string[] | null): Promise<void> {
  await o.exec(
    `INSERT INTO gidx_accepted (project, env, index_id, build, offered) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (project, env, index_id) DO UPDATE SET offered = excluded.offered, accepted = CASE WHEN build = excluded.build THEN accepted END, build = excluded.build WHERE build <= excluded.build`,
    o.project, o.env, b.id, b.build, shards && JSON.stringify(shards),
  );
}

/** What an operator accepted, all of it, before a bucket is told. */
async function recordAccepted(exec: RegistryExec, lease: DeployLease, b: IndexBuild, shards: readonly string[]): Promise<void> {
  // Nor of a build that another run found spent meanwhile: that run saw no acceptance, so it left `ready` where it was given.
  const [ok] = await exec(`UPDATE gidx_accepted SET accepted = ? WHERE project = ? AND env = ? AND index_id = ? AND build = ? AND EXISTS (SELECT 1 FROM gidx_builds b WHERE b.project = gidx_accepted.project AND b.env = gidx_accepted.env AND b.index_id = gidx_accepted.index_id AND b.build = gidx_accepted.build AND b.removed < b.build AND b.incs IS NOT NULL) AND ${LEASED} RETURNING 1 AS ok`, JSON.stringify(shards), lease.project, lease.env, b.id, b.build, ...leaseArgs(lease));
  if (!ok) await lease.renew();
  if (!ok) throw new Error(`the list of shards to accept for ${b.name}, or its build, is not in the registry any more, and nothing was accepted; run it again without --yes`);
}

// ------------------------------------------------------------------ the buckets

/** What a bucket says of an index (runtime `inspect`): `holding`: shards that said more is coming; `shed`: not complete before then. */
export type BucketIndex = { build: number; ready: number; since: number; check: string | null; shed: number; holding: string[]; /** Of a projection of the version that answered, some of the shards without a row of its `version`, each of which keeps every list from being complete, and of those that keep one of before while their `map` fails. */ without?: string[]; failing?: string[] };
type BucketAnswer = { b: number; answers: Array<boolean | { inc: string; least: number } | BucketIndex | null>; busy: boolean };
type BucketsPage = { n: number; incarnation: string; check: string | null; indexes: IndexRef[]; projections?: Array<{ id: string; name: string; shard: string; version: number; to?: string }>; buckets: Array<BucketAnswer | { b: number; error: string }>; next: number | null };
/** The global indexes and the projections of the version that answered. */
export const refsOf = (r: Pick<BucketsPage, "indexes" | "projections">): IndexRef[] => [...r.indexes, ...(r.projections ?? []).map(({ id, name, shard, version, to }) => ({ id, name, projection: { shard, version, ...(to ? { to } : {}) } }))];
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
  let layout: Pick<BucketsPage, "n" | "incarnation" | "check" | "indexes" | "projections"> | null = null;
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
  return { n, check: (layout as BucketsPage | null)?.check ?? null, indexes: layout ? refsOf(layout as BucketsPage) : [], answers, missed, error: missed.length ? errors.get(missed[0]!)! : null };
}

const shown = (missed: readonly number[]) => `${missed.slice(0, 8).join(", ")}${missed.length > 8 ? ` and ${missed.length - 8} more` : ""}`;
const missing = (r: AllBuckets) => new Error(`${r.missed.length} of ${r.n} index buckets did not answer (${shown(r.missed)}): ${r.error}`);

/** One value for every bucket's `inc` of an index: a walk that another machine goes on with compares it. */
export const incsDigest = (incs: readonly string[]) => createHash("sha256").update(incs.join("\n")).digest("hex");

/** What the buckets said of a build: their `inc`s, in the order of the buckets, and the highest build one of them knows. */
export type Announced = { incs: string[]; least: number };

/** Tells every bucket the builds. */
export async function announce(o: BucketCaller, builds: ReadonlyArray<IndexBuild & { since: number }>): Promise<Announced[]> {
  const r = await everyBucket(o, () => builds.map(({ id, build, since, projection }) => ({ op: "announce", index: id, build, since, ...(projection ? { projection: true } : {}) })));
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
  let left = o.indexes.map(({ above, ...ref }) => ({ ref, above: above ?? 0 }));
  for (let attempt = 0; left.length; attempt++) {
    if (attempt === 3) throw new Error(`the index buckets keep naming a later build of ${left.map((i) => i.ref.name).join(", ")}: another deploy is under way; run the command again`);
    const builds = [];
    for (const { ref, above } of left) builds.push({ ...ref, build: await takeNumber(o.exec, o.lease, ref, "build", above), since: 0 });
    for (const { ref } of left) await recordVersion(o.exec, o.lease, ref);
    const records = await readBuilds(o.exec, o.lease.project, o.lease.env);
    for (const b of builds) b.since = records.get(b.id)!.removed + 1;
    const said = await announce(o, builds);
    const again: typeof left = [];
    for (const [i, { build, since: _, ...ref }] of builds.entries()) {
      if (said[i]!.least > build) again.push({ ref, above: said[i]!.least });
      else {
        const [kept] = await o.exec(`UPDATE gidx_builds SET incs = ? WHERE project = ? AND env = ? AND index_id = ? AND build = ? AND removed < build AND ${LEASED} RETURNING 1 AS ok`, incsDigest(said[i]!.incs), o.lease.project, o.lease.env, ref.id, build, ...leaseArgs(o.lease));
        if (!kept) await o.lease.renew();
        out.push({ ...ref, build });
      }
    }
    left = again;
  }
  return out;
}

/** `ready` in every bucket, for the walk that began with `said`. `lost`: a bucket that is not the one it was, or took `ready` back. */
export async function giveReady(o: BucketCaller, builds: readonly IndexBuild[], said: readonly Announced[]): Promise<{ lost: IndexBuild | null; missing: string | null; check: string | null }> {
  const r = await everyBucket(o, (a, z) => builds.map((b, i) => ({ op: "ready", index: b.id, build: b.build, incs: said[i]!.incs.slice(a, z), ...(b.projection ? { projection: true } : {}) })));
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

/** A projection that is built, and whose lists say `complete: false` all the same: `shards` have no row, since their `map` fails. `unknown`: why nobody can say whether there are more. */
export type Rowless = { name: string; shards: string[]; unknown?: string };

/** Of the projections among `refs`, whose builds just got their `ready`, those that are not complete. Never throws. */
export async function rowlessOf(o: BucketCaller, refs: readonly IndexRef[]): Promise<Rowless[]> {
  const asked = refs.filter((r) => r.projection);
  if (!asked.length) return [];
  try {
    const seen = await inspectBuckets(o, asked.map((r) => r.id));
    return asked.flatMap(({ name }, i) => {
      const shards = seen.at.flatMap((a) => a[i]?.without ?? []).sort(compareCodePoints);
      return shards.length || seen.error !== null ? [{ name, shards, ...(seen.error === null ? {} : { unknown: `${seen.missed.length} of ${seen.n} index buckets did not answer: ${seen.error}` }) }] : [];
    });
  } catch (e) {
    return asked.map(({ name }) => ({ name, shards: [], unknown: (e as Error).message }));
  }
}

/** What the operator reads instead of "complete". */
export const rowlessText = (r: Rowless): string =>
  r.shards.length
    ? `${r.name} is built, but \`map\` fails in ${r.shards.slice(0, 5).join(", ")}${r.shards.length > 5 ? ", ..." : ""}, which ha${r.shards.length === 1 ? "s" : "ve"} no row of this version: every list says complete: false until it works there`
    : `${r.name} is built, and nobody could say whether \`map\` fails in a shard (${r.unknown})`;

/** Whether a bucket (`x`: what it says of the index) has the last build of `r` as `ready`; one that lost its data does not. */
export const countsIn = (x: BucketIndex | null, r: BuildRecord, check: string | null): boolean => x !== null && r.build > 0 && x.ready >= r.build && x.since <= r.build && x.check === checkOf(r, check);

/** An acceptance that did not reach every bucket, or may not have: `given` of `n` have the build as `ready`. */
export const acceptedText = (r: BuildRecord, given: number, n: number): string =>
  `${r.accepted.length} shard${r.accepted.length === 1 ? " was" : "s were"} accepted as missing (${r.accepted.slice(0, 5).join(", ")}${r.accepted.length > 5 ? ", ..." : ""}), and \`ready\` was given in ${given} of ${n} index buckets: there ${r.projection ? `an answer of ${r.name} may say complete: true without their rows` : `a lookup of ${r.name} may say that nobody has a key that one of them has`}`;

/** The buckets that know `shard`, writing nothing: from the first call that named it until its entries and its name are deleted, or until `forget`. */
export async function bucketsKnowing(o: BucketCaller, shard: string): Promise<{ had: number; missed: number[]; error: string | null }> {
  const r = await everyBucket(o, () => [{ op: "known", shard }]);
  return { had: [...r.answers.values()].filter((a) => a.answers[0] === true).length, missed: r.missed, error: r.error };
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
  /** `ember index ready --accept-missing`, of one build: `offer` records the shards that are not done, and `yes` accepts them if the last offer named each. */
  accept?: "offer" | "yes";
  now?: () => number;
  log(line: string): void;
}

export type BuildOutcome = { /** Of the builds that ended, by this run or another: not complete all the same. */ rowless?: Rowless[] } & BuildEnd;
type BuildEnd =
  /** `accepted`: the shards whose rows are missing, accepted now or by an earlier run. */
  | { state: "ready"; shards: number; accepted?: string[] }
  /** `complete`: those of `builds` that another run has ended meanwhile. To be run again: it goes on where it stopped, and asks again the shards whose names are among others than then. `offered`: `report.failed` can be accepted now. */
  | { state: "incomplete"; why: string; shards: number; report?: ShardWalkReport; offered?: true; lookups?: string; complete?: string[] }
  /** The builds of `spent` can never be `ready`, and the registry says so: each needs a new one. */
  | { state: "restart"; why: string; spent: Spent[]; lookups?: string }
  /** Another deploy changed the index since, or an earlier run found that the build is spent. `complete`: the indexes whose later build has ended. */
  | { state: "overtaken"; why: string; lookups?: string; complete?: string[] };

const WALK_RATE = 50;
const WORKING_WAIT_MS = 10 * 60_000;
const BLOCKED = {
  layout_secret: "global:main runs without the layout secret (EMBER_DIR_LAYOUT), although its catalog has moved to the buckets: it records nothing and its rows reach no global index",
  directory_secret: "the Worker has no EMBER_DIRECTORY_SECRET, so no shard can send its rows to a global index",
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

/** Asks one shard, of those that the catalog or the registry lists, to send its rows of `builds`. Null: it is done with each of them. */
export async function askShard(target: AdminTarget, builds: readonly IndexBuild[], shard: string): Promise<NotDone | null> {
  let a: GidxArmAnswer;
  try {
    a = await adminRequest<GidxArmAnswer>({ ...target, unlisted: true }, "POST", "/api/_ember/directory/arm", { shard });
  } catch (e) {
    if (e instanceof AdminApiError && (e.status === 401 || e.status === 403)) throw e;
    return { error: (e as Error).message, ...(e instanceof AdminApiError && e.status === 404 ? { old: true as const } : {}) };
  }
  if (a.refused) return { error: `${a.refused.code}: ${a.refused.message.split("\n")[0]}`, refused: true };
  for (const b of builds) {
    const has = a.done[b.id];
    if (has !== undefined && has > b.build) throw new WalkStop(`${b.name}: ${shard} is done with the build ${has}, later than ${b.build}`, { build: b, above: has });
  }
  // A projection's rows are in clear, and go without the secret.
  const blocked = a.blocked === "directory_secret" && builds.every((b) => b.projection) ? undefined : a.blocked;
  if (blocked === "layout_secret" || blocked === "directory_secret") throw new WalkStop(BLOCKED[blocked]);
  if (blocked) return { error: BLOCKED[blocked], working: true };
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
 * So does an acceptance, decided in the statement that reads it: a bucket that has the `ready` it allowed calls lookups
 * complete without those rows, and only a removal takes it back.
 */
export async function finishBuilds(o: BuildRun): Promise<BuildOutcome> {
  const r = await endBuilds(o);
  const rowless = await rowlessOf(o, r.state === "ready" ? o.builds : r.state === "restart" ? [] : o.builds.filter((b) => r.complete?.includes(b.name)));
  return rowless.length ? { ...r, rowless } : r;
}

async function endBuilds(o: BuildRun): Promise<BuildOutcome> {
  let r: BuildOutcome;
  try {
    r = await walkBuilds(o);
  } catch (e) {
    // A Worker without the layout answers no lookup either, and it has nobody to announce to.
    if (e instanceof AdminApiError && e.code === "not_bucketed") return { state: "incomplete", why: `the Worker in service does not reach the index buckets: ${e.message}`, shards: 0 };
    const lookups = await acceptedSoFar(o).catch(() => null);
    if (lookups && e instanceof Error) e.message += `. ${lookups}`;
    throw e;
  }
  if (r.state === "incomplete") {
    const now = await readBuilds(o.exec, o.project, o.env);
    const ended = o.builds.flatMap((b) => now.get(b.id) ?? []).filter((x) => x.ready === x.build && x.removed < x.build);
    const accepted = [...new Set(ended.flatMap((x) => x.accepted))];
    if (ended.length === o.builds.length) return { state: "ready", shards: r.shards, ...(accepted.length ? { accepted } : {}) };
    if (ended.length) r = { ...r, complete: ended.map((x) => x.name) };
    const lookups = await acceptedSoFar(o);
    return lookups === null ? r : { ...r, lookups };
  }
  // `live_since` stays, so that the next deploy finds the version that spent the build, and can say why it builds again.
  if (r.state === "restart")
    for (const { index, build, above } of r.spent) {
      const gone = above === null ? "1" : "EXISTS (SELECT 1 FROM gidx_accepted a WHERE a.project = gidx_builds.project AND a.env = gidx_builds.env AND a.index_id = gidx_builds.index_id AND a.build = gidx_builds.build AND a.accepted IS NOT NULL)";
      await o.exec(
        `UPDATE gidx_builds SET removed = CASE WHEN ${gone} THEN MAX(build + 1, ? + 1, unixepoch()) ELSE removed END, ready = CASE WHEN ${gone} THEN 0 ELSE ready END, build = CASE WHEN ${gone} THEN build ELSE MAX(build, ?) END, incs = NULL, walk = NULL WHERE project = ? AND env = ? AND index_id = ? AND build = ? AND removed < build`,
        above ?? 0, above ?? 0, o.project, o.env, index, build,
      );
    }
  if (r.state !== "restart" && r.state !== "overtaken") return r;
  const lookups = await withdrawRemoved(o);
  const now = await readBuilds(o.exec, o.project, o.env);
  const later = o.builds.filter((b) => (now.get(b.id)?.build ?? 0) > b.build);
  // A walk learns of a later deploy from the version in service too, or from a shard, and then took its own build for spent.
  if (r.state === "restart" && later.length === o.builds.length && later.every((b) => now.get(b.id)!.incs !== null)) r = { state: "overtaken", why: `${r.why}. ${later.map((b) => `${b.name}: its build is ${now.get(b.id)!.build} now, not ${b.build}`).join("; ")}` };
  if (r.state === "overtaken") {
    const complete = later.filter((b) => now.get(b.id)!.ready === now.get(b.id)!.build && now.get(b.id)!.removed < now.get(b.id)!.build).map((b) => b.name);
    if (complete.length) r = { ...r, complete };
  }
  return lookups === null ? r : { ...r, lookups };
}

/** What lookups say while an acceptance has not reached every bucket; null: nothing was accepted, or it has. */
async function acceptedSoFar(o: BuildRun): Promise<string | null> {
  const now = await readBuilds(o.exec, o.project, o.env);
  const open = o.builds.flatMap((b) => now.get(b.id) ?? []).filter((r) => r.accepted.length && r.ready !== r.build);
  if (!open.length) return null;
  const seen = await inspectBuckets(o, open.map((r) => r.id));
  return `${open.map((r, i) => acceptedText(r, seen.at.filter((a) => countsIn(a[i] ?? null, r, seen.check)).length, seen.n)).join(". ")}. Running it again goes on with that`;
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
  if (gone.every((r) => r.projection)) return `Answers of ${names} are ${stale ? `called complete until the next deploy although rows may be missing, because not every index bucket could be told: ${stale.message}. Deploy again, or run this again to tell them` : `incomplete until the next deploy builds ${gone.length > 1 ? "them" : "it"} again`}`;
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
  /** What an earlier run accepted holds for the build: those shards hold nothing back, whatever they say now. */
  const without = had.map((r) => new Set(r.accepted));
  const ask = async (shard: string): Promise<NotDone | null> => {
    const mine = o.builds.filter((_, i) => !without[i]!.has(shard));
    // `global:main` also says that the version is live.
    if (!mine.length && shard !== "global:main") return null;
    // A shard of another kind has no row, and is not woken to say so.
    if (shard !== "global:main" && mine.every((b) => b.projection && b.projection.shard !== shardKindOf(shard))) return null;
    const r = await askShard(o.target, mine, shard);
    if (!mine.length) return r?.old ? r : null;
    if (!r) done.add(shard);
    return r;
  };

  // The progress of a walk that another one overtook comes too late to say anything of a build that is `ready`.
  const record = (walk: WalkProgress | null, ready?: string | null) =>
    Promise.all(o.builds.map((b) => o.exec(`UPDATE gidx_builds SET live_since = ?, walk = ?${ready === undefined ? "" : ", ready = build, secret_check = ?"} WHERE project = ? AND env = ? AND index_id = ? AND build = ? AND removed < build${ready === undefined ? " AND ready < build" : ""}`, since[0], walk && JSON.stringify(walk), ...(ready === undefined ? [] : [b.projection ? null : ready]), o.project, o.env, b.id, b.build)));
  // One walk covers all the builds, so its progress counts only when each of them has the same.
  const from = had.every((r) => JSON.stringify(r.walk) === JSON.stringify(had[0]!.walk)) ? had[0]!.walk : null;
  let report: ShardWalkReport;
  try {
    const main = await untilLive(ask, o.sleep);
    const whole = environmentShards(o);
    // Projections alone: the shards of other kinds are left out before the walk paces its calls, and are none of its first ones, all of which may fail.
    const kinds = o.builds.every((b) => b.projection) ? new Set(o.builds.map((b) => b.projection!.shard)) : null;
    report = await walkShards({
      ...whole, ...(kinds ? { catalog: async () => (await whole.catalog()).filter((s) => kinds.has(shardKindOf(s))) } : {}), label: nounOf(o.builds), doing: "asking", done: "done", main, ask, from, overtaken,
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
  const failed = report.failed.map((f) => f.shard);
  if (failed.length) {
    const not = `${failed.length} shard${failed.length === 1 ? " is" : "s are"} not done`;
    const r = had[0]!;
    if (!o.accept) return incomplete(not);
    if (o.builds.length !== 1) throw new Error("internal: shards are accepted for one index at a time");
    if (o.accept === "offer") {
      const few = r.accepted.length + failed.length <= ACCEPT_MAX;
      await recordOffer(o, o.builds[0]!, few ? failed : null);
      return few ? { ...incomplete(not), offered: true } as BuildOutcome : incomplete(`${not}, and at most ${ACCEPT_MAX} can be accepted as missing`);
    }
    const unseen = failed.filter((s) => !r.offered?.includes(s));
    if (unseen.length) return incomplete(`${not}, and nothing was accepted, because ${unseen.length} of them ${unseen.length === 1 ? "was" : "were"} not in the list that --accept-missing showed: ${unseen.slice(0, 20).join(", ")}${unseen.length > 20 ? ` and ${unseen.length - 20} more` : ""}`);
  }

  const lease = await DeployLease.acquire(o.exec, o.project, o.env, "index-ready", o.now);
  try {
    // Under the lock nobody records a removal or goes live, and what a killed deploy sent has landed or is seen by the next.
    const late = await overtaken();
    if (late) return { state: "overtaken", why: late };
    const last = await look();
    if (last) return last;
    // Before the first bucket is told: from then on lookups may be complete without those rows, however this run ends.
    if (failed.length) await recordAccepted(o.exec, lease, o.builds[0]!, [...had[0]!.accepted, ...failed]);
    await lease.renew();
    const { lost, missing: unanswered, check } = await giveReady(o, o.builds, said);
    if (lost) return spent(lost, `${lost.name}: an index bucket lost its data or had its \`ready\` taken back during the walk, or the directory secret changed`);
    if (unanswered !== null) return incomplete(unanswered);
    await record(null, check);
    const accepted = [...new Set([...had.flatMap((r) => r.accepted), ...failed])];
    return { state: "ready", shards: done.size, ...(accepted.length ? { accepted } : {}) };
  } finally {
    await lease.release();
  }
}
