// What `ember deploy` does for global indexes (#248 slice 2c2, docs/design/routing.md §3.7) and projections (#249): which builds the new version
// names, what is recorded and taken back before it goes live, and the second version of a deploy that adds or rebuilds
// one. The numbers, the calls to the index buckets and the walk are `../global-indexes.ts`.

import { randomBytes } from "node:crypto";
import { compareCodePoints, globalIndexesOf, type ProjectionManifest, type SchemaManifest } from "@freecorps/ember-server";
import { DeployLease } from "../deploy-lease.ts";
import { deploymentsWith, latestVersion, onlyOwn, type OwnDeployments, putLive } from "../directory-losses.ts";
import type { RegistryExec } from "../directory-registry.ts";
import { type BuildOutcome, type BuildRecord, finishBuilds, type GidxArmAnswer, GIDX_VAR, incompleteText, type IndexBuild, type IndexRef, nounOf, NOT_LISTED, refsOf, readBuilds, recordLive, recordRemoval, removeIndexes, rowlessText, type ServedVersion, servedVersions, startBuilds, withdrawReady } from "../global-indexes.ts";
import { AdminApiError, adminRequest, type AdminTarget } from "../shards.ts";
import { CloudflareApiError, type CfClient } from "./cf.ts";

export const DIRECTORY_SECRET = "EMBER_DIRECTORY_SECRET";

/** The most that a call which puts a version in service may take: well under the deploy lock's 5 minutes. */
export const GO_LIVE_MS = 120_000;
/** How long a deploy waits for the version it put in service to answer (a new Worker's route takes the longest). */
const ANSWERS_MS = 120_000;
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const OVERTAKEN = "another deployment was made since its first version (a deploy, a rollback or a changed secret), and its code must not replace that one's";
/** Between its two versions, something else was put in service or changed an index. */
class Overtaken extends Error {}

/** A deploy the state of the environment's global indexes does not allow; nothing went live. */
export class IndexDeployError extends Error {
  override name = "IndexDeployError";
}

export interface IndexDeployOptions {
  client: CfClient;
  /** Null: a deploy without the account registry. */
  exec: RegistryExec | null;
  project: string;
  env: string;
  worker: string;
  /** Null: a prebuilt input without its schema. */
  schema: SchemaManifest | null;
  /** The app's. */
  projections?: readonly ProjectionManifest[];
  /** The Worker as it was read before anything was uploaded. */
  exists: boolean;
  secrets: readonly string[];
  /** Whether the environment's shard catalog is in the bucket layout once this deploy is live. */
  bucketed: boolean;
  admin(): Promise<AdminTarget | null>;
  gradual: boolean;
  /** A migration's own deploy of the version in service: it changes no index. */
  migration: boolean;
  /** `--allow-stale-lookups`. */
  allowStale: boolean;
  /** `--rebuild-index`: the names of indexes and projections that get a new build whatever is known of the last one (`rebuildProblem` checked them). */
  rebuild?: readonly string[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log(line: string): void;
}

export type IndexDeployReport = {
  kept: IndexBuild[];
  built: IndexBuild[];
  removed: string[];
  outcome?: BuildOutcome;
  /** The names of those that are not complete at the end of the deploy, or that nobody could ask about; absent: none. */
  open?: string[];
};

/** What the upload carries, and what has to happen around it. */
export interface IndexDeploy {
  /** `EMBER_GIDX` of the version to upload first; null: none. */
  readonly var: string | null;
  /** The directory secret, generated because the Worker has none. */
  readonly secret: string | null;
  /** Whether a second version follows (`second`). */
  readonly twice: boolean;
  /** Runs the one call that puts a version in service, under the deploy lock, once no answer can be wrong because of it. */
  goLive<T>(call: (withinMs: number) => Promise<T>): Promise<T>;
  /** The deploy is in the registry. `split`: another version still takes traffic. `own`: the deployments it made after `versionId`'s. */
  recorded(split: boolean, versionId: string | null, own: OwnDeployments): Promise<void>;
  /**
   * The second version: `deploy` uploads it with that `EMBER_GIDX`, puts it in service through `goLive`, records it and answers its id.
   * It sends no secret: one that was changed since the first version would come back.
   */
  second(deploy: (gidx: string) => Promise<string>): Promise<void>;
  /**
   * The walk that completes what this version names, or what is wrong with it. Never throws. `before`: runs first if it walks. `stop`:
   * why no shard can be asked. Also for a deploy that ended before its second version.
   */
  finish(before?: () => Promise<void>, stop?: string): Promise<void>;
  /** Ends the deploy, however it went. */
  close(): Promise<void>;
  readonly report: IndexDeployReport;
}

const list = (xs: ReadonlyArray<{ name: string }>) => xs.map((x) => x.name).join(", ");
const gidxVar = (builds: readonly IndexBuild[]) => JSON.stringify(Object.fromEntries(builds.map((b) => [b.id, b.build])));

/** Why an index, or a projection of `version`, cannot keep the build of `r`; null: every version in service since that build went live (`served`) names it. */
export function whyNew(r: BuildRecord | undefined, served: readonly ServedVersion[] | null, o: { secret: boolean; check: string | null; unsure: string | null; doubt?: string | null; version?: number }): string | null {
  if (!r?.build) return "it is new";
  if (o.version !== undefined && r.projection?.version !== o.version) return `its version is ${o.version}, and its last build is of ${r.projection ? `version ${r.projection.version}` : "none that is known"}`;
  if (!o.secret) return `the Worker has no ${DIRECTORY_SECRET}, so its entries cannot be read any more`;
  if (r.liveSince === null) return "it was removed, or no version with its last build is known to have gone live";
  if (r.incs === null && r.removed < r.build) return "its last build cannot end: an index bucket lost its data, or knows a later build";
  if (!served) return `a version without it may have been in service: ${o.unsure ?? NOT_LISTED}`;
  for (const v of served) {
    const has = v.builds[r.id];
    if (has === r.build) continue;
    const now = v.serving ? "in service" : "that was in service since its last build";
    if (has === undefined) return `the version ${now} (${v.id.slice(0, 8)}) has no build of it: a rollback, or a deploy made outside this CLI. What that version wrote is in no index bucket`;
    return `the version ${now} (${v.id.slice(0, 8)}) names its build ${has}, not ${r.build}: a rollback, or a deploy made outside this CLI. The index buckets refuse that build, so none of its lookups is complete`;
  }
  if (o.doubt) return `a version without it may have been in service: ${o.doubt}`;
  if (o.check !== null && r.check !== null && r.check !== o.check) return `${DIRECTORY_SECRET} changed, so its entries cannot be read any more`;
  return r.incs === null ? "its last build is spent: an index bucket lost its data or knows a later build, or a version without it served" : null;
}

/** The global indexes and the projections of an app. */
export const indexRefs = (schema: SchemaManifest | null, projections: readonly ProjectionManifest[] = []): IndexRef[] => [
  ...(schema ? globalIndexesOf(schema).map(({ id, name }) => ({ id, name })) : []),
  ...projections.map(({ id, name, version, shard, digest }) => ({ id, name, projection: { version, shard, digest } })),
];

/** What is wrong with the names of `--rebuild-index`, or null. */
export function rebuildProblem(schema: SchemaManifest | null, names: readonly string[], projections: readonly ProjectionManifest[] = []): string | null {
  const indexes = indexRefs(schema, projections);
  const unknown = names.filter((name) => !indexes.some((i) => i.name === name));
  return unknown.length ? `--rebuild-index: the ${projections.length ? "app has no global index or projection" : "schema has no global index"} ${unknown.join(", ")} (${indexes.length ? `it has ${list(indexes)}` : "it has none"}); nothing was uploaded` : null;
}

/** Why `p` cannot be deployed: its `version` was built here with another shape, and a row does not say which one it has. Null: it can. */
export function shapeProblem(p: IndexRef, last: { version: number; digest?: string; shapes?: Record<string, string> } | undefined): string | null {
  const { version, digest } = p.projection!;
  const shapes = last?.shapes ?? (last?.digest ? { [last.version]: last.digest } : {});
  const was = shapes[version];
  if (!was || was === digest) return null;
  return `projection ${p.name}: its value, from, shard or orderBy is not what version ${version} had when it was built here. Raise version to ${Math.max(...Object.keys(shapes).map(Number)) + 1}, so that no reader takes a row of the old shape for one of the new`;
}

/** Null: neither the app nor the environment has, or had, a global index or a projection. */
export async function planIndexDeploy(o: IndexDeployOptions): Promise<IndexDeploy | null> {
  const indexes = indexRefs(o.schema, o.projections);
  /** Only a global index needs the directory secret: its entries hold digests, and a projection's rows are in clear. */
  const keyed = indexes.some((i) => !i.projection);
  let noun = nounOf(indexes);
  if (!o.exec) {
    if (indexes.length) throw new IndexDeployError(`${noun} (${list(indexes)}) need the account registry, which gives their builds a number; deploy with it`);
    return null;
  }
  const exec = o.exec;
  const { project, env, log } = o;
  const say = (line: string) => log(`  ${noun}: ${line}`);
  const warn = (line: string) => log(`  warning: ${noun}: ${line}`);
  const hadSecret = o.exists && o.secrets.includes(DIRECTORY_SECRET);
  const read = async () => {
    const records = await readBuilds(exec, project, env);
    if (!o.exists && !indexes.length && !records.size) return null;
    if (!o.exists) return { records, deployment: null, serving: [] as ServedVersion[], served: new Map<string, ServedVersion[] | null>(), doubts: new Map<string, string | null>(), unsure: null };
    const since = [...new Set([...records.values()].flatMap((r) => r.liveSince ?? []))];
    // An answer that says nothing of the past must not keep a deploy from going live: the indexes are built again.
    let unsure: string | null = null;
    // One that has none of them, for all that its app, its registry and its secrets say, goes live also when this cannot be read.
    const none = !indexes.length && !records.size && !hadSecret;
    const s = await servedVersions(o.client, o.worker, since)
      .catch((e: unknown) => ((unsure = (e as Error).message), servedVersions(o.client, o.worker, [])))
      .catch((e: unknown) => {
        if (!none) throw e;
        log(`  warning: nobody could say whether the version in service has a projection that this deploy takes out (${(e as Error).message}). If it has one, its rows stay in the index buckets: deploy again`);
        return null;
      });
    // The registry may have lost what it knew. The secret, or a build that a version in service names, tells it.
    if (!s || (none && s.serving.every((v) => !Object.keys(v.builds).length))) return null;
    return { records, deployment: s.deployment, serving: s.serving, served: new Map(since.map((id, i) => [id, s.versions[i] ?? null])), doubts: new Map(since.map((id, i) => [id, s.doubts?.[i] ?? null])), unsure };
  };
  const seen = await read();
  if (!seen) return null;
  const { records, serving } = seen;
  if (indexes.length && !o.bucketed) throw new IndexDeployError(`${project}/${env}: ${noun} (${list(indexes)}) live in the buckets of the shard catalog, and this environment's catalog is still in the global layout. Migrate it first: ember shards directory migrate --env ${env}; nothing was uploaded`);

  const report: IndexDeployReport = { kept: [], built: [], removed: [] };
  if (o.migration) {
    // The same code as the version in service, so the same builds, whatever they are.
    const same = serving.length > 0 && serving.every((v) => JSON.stringify(v.builds) === JSON.stringify(serving[0]!.builds)) ? serving[0]!.builds : {};
    const text = Object.keys(same).length ? JSON.stringify(same) : null;
    const nothing = async () => {};
    return { var: text, secret: null, twice: false, goLive: (call) => call(GO_LIVE_MS), recorded: nothing, second: nothing, finish: nothing, close: nothing, report };
  }

  const shapes = indexes.flatMap((i) => (i.projection && shapeProblem(i, records.get(i.id)?.projection)) || []);
  if (shapes.length) throw new IndexDeployError(`${project}/${env}: ${shapes.join(". ")}; nothing was uploaded`);

  const target = await o.admin();
  const caller = () => {
    if (!target) throw new IndexDeployError(`${project}/${env}: this deploy has to tell the index buckets about ${[...new Set([...starts, ...removals].map((i) => i.name))].join(", ")}, and for that it needs EMBER_ADMIN_TOKEN and the Worker's URL (--url); nothing went live`);
    return { target, ...(o.sleep ? { sleep: o.sleep } : {}) };
  };
  // The secret's check value, from the Worker in service. One that does not say it is no reason for a rebuild: a lookup
  // compares it too, and is not complete under another secret.
  const check = hadSecret && target && indexes.some((i) => !i.projection && records.get(i.id)?.check)
    ? await adminRequest<{ check: string | null }>(target, "POST", "/api/_ember/directory/buckets", { limit: 1, ops: [] }).then((r) => r.check, () => null)
    : null;
  const starts: Array<IndexRef & { why: string }> = [];
  for (const i of indexes) {
    const r = records.get(i.id);
    const why = o.rebuild?.includes(i.name) ? "--rebuild-index asked for it" : whyNew(r, seen.served.get(r?.liveSince ?? "") ?? null, { ...(i.projection ? { secret: true, check: null, version: i.projection.version } : { secret: hadSecret, check }), unsure: seen.unsure, doubt: seen.doubts.get(r?.liveSince ?? "") ?? null });
    if (why) starts.push({ ...i, why });
    else report.kept.push({ ...i, build: r!.build });
  }
  // What may be complete in the buckets, or is named by a version in service, and will not be by the first version of this one.
  const wanted = new Set(report.kept.map((b) => b.id));
  const known = new Map<string, IndexRef>();
  const lost = serving.some((v) => Object.keys(v.builds).some((id) => !records.has(id) && !indexes.some((i) => i.id === id)));
  // Only the Worker in service has their names then.
  const named = lost && target ? await adminRequest<Parameters<typeof refsOf>[0]>(target, "POST", "/api/_ember/directory/buckets", { limit: 1, ops: [] }).then(refsOf, () => []) : [];
  for (const v of serving) for (const id of Object.keys(v.builds)) known.set(id, records.get(id) ?? [...indexes, ...named].find((i) => i.id === id) ?? { id, name: id });
  for (const r of records.values()) if (r.build > r.removed) known.set(r.id, r);
  const removals = [...known.values()].filter((i) => !wanted.has(i.id)).sort((a, b) => compareCodePoints(a.name, b.name));
  const dropped = removals.filter((r) => !indexes.some((i) => i.id === r.id));
  report.removed = dropped.map((r) => r.name);
  noun = nounOf([...indexes, ...removals]);
  const twice = starts.length > 0;

  if (o.gradual && (twice || removals.length)) throw new IndexDeployError(`${project}/${env}: this deploy ${twice ? `builds ${list(starts)}` : `removes ${list(dropped)}`}, and while two versions share the traffic ${noun === "projections" ? "a projection" : "a global index"} is complete in neither. Run it without --gradual; nothing was uploaded`);
  if (twice || removals.length) caller();
  for (const s of starts) say(`${s.name} is built: ${s.why}`);
  if (dropped.length) say(`${list(dropped)} ${dropped.length === 1 ? "is" : "are"} not in the ${dropped.some((r) => r.projection) ? "app" : "schema"} any more: removed, with ${dropped.length === 1 ? "its" : "their"} entries`);
  if (twice) say(`this deploy goes live twice, with the same code: first without the build${starts.length === 1 ? "" : "s"}, since every index bucket has to hear of a build before a version names it, then with ${starts.length === 1 ? "it" : "them"}. The Durable Objects restart both times. Until the build ends, ${incompleteText(starts)}`);

  let lease: DeployLease | null = null;
  /** A call that puts a version in service was sent and may still land: the lock then ends by itself, and not before. */
  let sent = false;
  let first = true;
  /** Indexes that were called complete until this deploy took it back, before anything went live. */
  let withdrawn: readonly IndexRef[] = [];
  /** Cloudflare's id of the deployment in service once the first version was recorded; `overtaken`: why there is none to go on from. */
  let mine: string | null = null;
  /** Its version: the latest upload, until somebody else uploads one. */
  let base: string | null = null;
  let overtaken = "Cloudflare's list does not show its first version in service";
  const facts = (r: Awaited<ReturnType<typeof read>>) => JSON.stringify([[...(r?.records.values() ?? [])].map((x) => [x.id, x.build, x.removed]), r?.deployment]);
  const take = async () => {
    lease = await DeployLease.acquire(exec, project, env, "deploy", o.now);
    if (lease.after) say(`the deploy lock of ${lease.after} had ended without a release (a deploy that was killed): what is live was read again`);
  };
  const close = async () => {
    const l = lease;
    lease = null;
    if (l && !sent) await l.release().catch((e: unknown) => warn(`the deploy lock was not released (${(e as Error).message}); it ends by itself in 5 minutes`));
  };

  /** Before the first version: nobody changed anything since the plan, and no bucket calls an index complete that it leaves out. */
  const prepare = async () => {
    await take();
    if (facts(await read()) !== facts(seen)) throw new IndexDeployError(`${project}/${env}: another deploy went live, or changed a global index, since this one began; nothing went live. Run it again`);
    // Every version up to the one in service named these builds, so the next look begins there.
    if (report.kept.length) await recordLive(exec, lease!, report.kept, seen.deployment!);
    if (!removals.length) return;
    // The numbers first: whatever happens next, these builds are over, and an index that comes back is built again.
    const over = [];
    for (const r of removals) over.push({ id: r.id, upTo: await recordRemoval(exec, lease!, r) });
    withdrawn = removals;
    const { missed, error, later } = await withdrawReady({ ...caller(), lease: lease! }, over);
    if (later.length) throw new IndexDeployError(`${project}/${env}: an index bucket knows a later build of ${list(removals.filter((r) => later.includes(r.id)))} than this deploy, whose registry must have been restored from a backup, or another deploy went past it; nothing went live. Run it again`);
    if (!missed.length) return;
    const where = `${missed.length} index bucket${missed.length === 1 ? "" : "s"} (${missed.slice(0, 8).join(", ")}${missed.length > 8 ? "..." : ""}) did not answer: ${error}`;
    const risk = removals.every((r) => r.projection) ? `for a while an answer of ${list(removals)} may say complete: true although rows are missing` : `for a while a lookup of ${list(removals)} may say that nobody has the key when somebody has`;
    if (!o.allowStale) throw new IndexDeployError(`${project}/${env}: ${list(removals)} could not be marked incomplete before a version without ${removals.length === 1 ? "it" : "them"} goes live. ${where}. Nothing went live. Run the deploy again, or, if it cannot wait, with --allow-stale-lookups. The risk: ${risk}. The index is built again when it comes back`);
    warn(`going live all the same (--allow-stale-lookups): ${where}. ${risk[0]!.toUpperCase()}${risk.slice(1)}`);
  };

  /** Before the second version: the deployment in service is still the one of the first. Its code would replace any other. */
  const stillMine = async () => {
    if (mine !== null && (await deploymentsWith(o.client, o.worker, (all) => all.some((d) => d.id === mine), o.sleep))[0]?.id !== mine) {
      mine = null;
      overtaken = OVERTAKEN;
    }
    if (mine === null) throw new Overtaken(overtaken);
  };

  const goLive = async <T>(call: (withinMs: number) => Promise<T>): Promise<T> => {
    try {
      await (first ? prepare() : stillMine());
      first = false;
      await lease!.cover(GO_LIVE_MS);
      sent = true;
      const r = await call(GO_LIVE_MS);
      sent = false;
      withdrawn = [];
      return r;
    } catch (e) {
      // A plain refusal changed nothing. Anything else may still land.
      if (e instanceof CloudflareApiError && e.status < 500 && !e.earlierUnknown) sent = false;
      if (withdrawn.length && e instanceof Error) e.message += `. ${list(withdrawn)} ${withdrawn.length === 1 ? "was" : "were"} already marked incomplete for this deploy: until the next ember deploy, which builds ${withdrawn.length === 1 ? "it" : "them"} again if the ${withdrawn.some((r) => r.projection) ? "app" : "schema"} has ${withdrawn.length === 1 ? "it" : "them"}, no ${withdrawn.some((r) => r.projection) ? "answer" : "lookup"} of ${withdrawn.length === 1 ? "it" : "them"} is complete in the version in service either`;
      throw e;
    }
  };

  const recorded = async (split: boolean, versionId: string | null, own: OwnDeployments) => {
    // Under the lock: whatever is put in service from here on is another deploy's, also with the very same builds.
    if (twice) {
      try {
        const all = await deploymentsWith(o.client, o.worker, (x) => putLive(x, versionId) >= own.length, o.sleep);
        const at = putLive(all, versionId);
        if (onlyOwn(all, versionId, own) && (all[at + 1]?.id ?? null) === seen.deployment) (mine = all[0]!.id), (base = all[0]!.versions[0]!);
        else if (at >= 0) overtaken = OVERTAKEN;
      } catch (e) {
        overtaken = `Cloudflare's list of deployments could not be read (${(e as Error).message})`;
      }
    }
    // Entries go once no version with the index takes traffic, those an earlier deploy could not delete as well.
    const now = await readBuilds(exec, project, env);
    const owed = [...now.values()].filter((r) => r.removed > r.erased && !indexes.some((i) => i.id === r.id));
    await close();
    if (split || !owed.length || !target) return;
    try {
      const r = await removeIndexes(caller(), owed.map((x) => ({ id: x.id, upTo: x.removed })));
      if (r.missed.length) throw new Error(`${r.missed.length} index buckets did not answer: ${r.error}`);
      for (const x of owed) await exec("UPDATE gidx_builds SET erased = ? WHERE project = ? AND env = ? AND index_id = ? AND removed = ?", x.removed, project, env, x.id, x.removed);
      say(`${list(owed)}: every index bucket deletes ${owed.length === 1 ? "its" : "their"} entries`);
    } catch (e) {
      warn(`the entries of ${list(owed)} were not deleted everywhere (${(e as Error).message}); no lookup reads them, and the next deploy deletes them`);
    }
  };

  /** The version in service has this schema's indexes. */
  const answers = async () => {
    const sleep = o.sleep ?? realSleep;
    for (let waited = 0, wait = 500; ; waited += wait, wait = Math.min(wait * 2, 10_000)) {
      let why: string;
      try {
        const r = await adminRequest<Parameters<typeof refsOf>[0]>(caller().target, "POST", "/api/_ember/directory/buckets", { limit: 1, ops: [] });
        const has = refsOf(r);
        if (indexes.every((i) => has.some((x) => x.id === i.id && x.projection?.version === i.projection?.version))) return;
        why = `it still answers without the new ${indexes.some((i) => !i.projection) ? "index" : "projection"}`;
      } catch (e) {
        if (!(e instanceof AdminApiError) && !(e instanceof TypeError)) throw e;
        why = (e as Error).message;
      }
      if (waited >= ANSWERS_MS) throw new Error(`the version that is live does not answer (${why})`);
      await sleep(wait);
    }
  };

  const second = async (deploy: (gidx: string) => Promise<string>) => {
    if (!twice) return;
    try {
      await answers();
      await take();
      // Its first version is what is live, and its numbers are still the last ones.
      await stillMine();
      const now = await readBuilds(exec, project, env);
      if (report.kept.some((b) => now.get(b.id)?.build !== b.build || now.get(b.id)!.removed > b.build)) throw new Overtaken("another deploy changed a global index since its first version");
      await lease!.renew();
      const built = await startBuilds({ ...caller(), exec, lease: lease!, indexes: starts });
      // The second version takes its secrets from the latest upload, which may be of a deploy that waits for this one's lock: its admin
      // token would go live, though it says that nothing did. What is left is an upload between this answer and ours.
      const latest = await latestVersion(o.client, o.worker);
      if (latest !== base) throw new Overtaken(latest === null ? "Cloudflare did not say which version was uploaded last, and the second one takes its secrets from that" : `the version ${latest.slice(0, 8)} was uploaded since its first one, and the second one would take its secrets from that`);
      const before = mine;
      const id = await deploy(gidxVar([...report.kept, ...built]));
      report.built = built;
      // The version is new, so the oldest deployment that has it is this one. Without this record the walk below says so, and the next deploy builds again.
      const all = await deploymentsWith(o.client, o.worker, (x) => !!x[putLive(x, id)]?.id, o.sleep);
      const d = all[putLive(all, id)];
      const under = all[putLive(all, id) + 1];
      if (d && under && under.id !== before) warn(`the deployment ${under.id?.slice(0, 8)} (version ${under.versions.map((v) => v.slice(0, 8)).join(" + ")}) went live right before the second version of this deploy, which replaced its code. If that code should be in service, deploy it again`);
      if (d?.id) await recordLive(exec, lease!, built, d.id);
    } catch (e) {
      if (report.built.length) return void warn(`the deployment of ${list(starts)} was not recorded (${(e as Error).message})`);
      if (e instanceof Overtaken) throw new IndexDeployError(`${project}/${env}: this deploy stopped before its second version: ${e.message}. ${list(starts)} ${starts.length === 1 ? "has" : "have"} no build of this deploy. Look at what is in service, and run ember deploy again with the code that should be`, { cause: e });
      throw new IndexDeployError(`${project}/${env}: the new code is live and works, but ${list(starts)} ${starts.length === 1 ? "has" : "have"} no build yet (${(e as Error).message}), so no ${starts.some((i) => i.projection) ? "answer" : "lookup"} of ${starts.length === 1 ? "it" : "them"} is complete. Run ember deploy again: it goes on from here`, { cause: e });
    } finally {
      await close();
    }
  };

  const finish = async (before?: () => Promise<void>, stop?: string) => {
    const ended = twice && !report.built.length;
    if (ended) report.outcome = { state: "incomplete", why: "this deploy ended before its second version", shards: 0 };
    const left = (names: readonly string[]) => void (names.length && (report.open = [...new Set([...(report.open ?? []), ...names])]));
    if (ended) left(starts.map((i) => i.name));
    if (ended) warn(`this deploy ended before its second version, so ${list(starts)} ${starts.length === 1 ? "has" : "have"} no build yet, and no ${starts.some((i) => i.projection) ? "answer" : "lookup"} of ${starts.length === 1 ? "it" : "them"} is complete. Run ember deploy again: it goes on from here`);
    const named = [...report.kept, ...report.built];
    if (!named.length) return;
    try {
      const now = await readBuilds(exec, project, env);
      const open = named.filter((b) => now.get(b.id)?.ready !== b.build);
      if (!open.length) {
        const main = target && (await adminRequest<GidxArmAnswer>(target, "POST", "/api/_ember/directory/arm", { shard: "global:main" }).catch((e: unknown) => void warn(`global:main did not say whether it can send to the index buckets (${(e as Error).message}). The builds are done, and this changes nothing in them`)));
        if (main?.blocked === "layout_secret") log(`  ${layoutSecretMissing(env)}`);
        return;
      }
      const why = target ? stop : "this deploy had no EMBER_ADMIN_TOKEN, or no URL of the Worker (--url), so it could ask no shard";
      if (why) {
        const r: BuildOutcome = { state: "incomplete", why, shards: 0 };
        report.outcome ??= r;
        left(open.map((b) => b.name));
        for (const l of outcomeLines(open, r, env)) log(l);
        return;
      }
      await before?.().catch((e: unknown) => log(`  warning: ${(e as Error).message}`));
      const r = await finishBuilds({ ...caller(), exec, project, env, builds: open, served: (since) => servedVersions(o.client, o.worker, since), log, ...(o.now ? { now: o.now } : {}) });
      report.outcome ??= r;
      left(open.map((b) => b.name).filter((name) => !isComplete(r, name)));
      for (const l of outcomeLines(open, r, env)) log(l);
    } catch (e) {
      report.outcome ??= { state: "incomplete", why: (e as Error).message, shards: 0 };
      left(named.map((b) => b.name));
      warn(`the build of ${list(named)} stopped (${(e as Error).message}). Until it ends, ${incompleteText(named)}. ember index ready --env ${env} goes on from there, and so does the next deploy`);
    }
  };
  return { var: report.kept.length ? gidxVar(report.kept) : null, secret: keyed && !hadSecret ? randomBytes(32).toString("base64url") : null, twice, goLive, recorded, second, finish, close, report };
}

/** `global:main` holds the marker of an open bucket layout and its Worker has no layout secret: exception (c) of §4. */
export const layoutSecretMissing = (env: string) =>
  `warning: global indexes: global:main runs without EMBER_DIR_LAYOUT, although its shard catalog has moved to the buckets. Until the secret is back it sends nothing to the index buckets, and a lookup may say complete: true without what it wrote. Look at the registry's record with \`ember shards directory status --env ${env}\`, then deploy again: the deploy sends the secret`;

/** Whether the index or projection `name`, one of those that the walk was for, answers `complete: true` after it. */
export const isComplete = (r: BuildOutcome, name: string): boolean =>
  !r.rowless?.some((x) => x.name === name) && (r.state === "ready" || ((r.state === "overtaken" || r.state === "incomplete") && !!r.complete?.includes(name)));

/** What the operator reads at the end of a build that ran. */
export function outcomeLines(builds: readonly IndexBuild[], { rowless = [], ...r }: BuildOutcome, env: string): string[] {
  if (rowless.length) {
    const rest = builds.filter((b) => !rowless.some((x) => x.name === b.name));
    return [...(rest.length ? outcomeLines(rest, r, env) : []), ...rowless.map((x) => `  warning: projections: ${rowlessText(x)}. ember index status --env ${env} says more`)];
  }
  const ended = r.state === "overtaken" || r.state === "incomplete" ? builds.filter((b) => r.complete?.includes(b.name)) : [];
  if (ended.length) return [`  ${nounOf(ended)}: ${list(ended)}: complete, by ${r.state === "overtaken" ? `a later deploy (${r.why})` : "another run"}`, ...(ended.length < builds.length ? outcomeLines(builds.filter((b) => !ended.includes(b)), { ...r, complete: [] } as BuildOutcome, env) : [])];
  const what = list(builds);
  const noun = nounOf(builds);
  if (r.state === "ready") return [`  ${noun}: ${what}: complete (${r.shards} shard${r.shards === 1 ? "" : "s"} asked)${r.accepted ? `, without the rows of ${r.accepted.length} shard${r.accepted.length === 1 ? "" : "s"} accepted as missing: ${r.accepted.slice(0, 5).join(", ")}${r.accepted.length > 5 ? ", ..." : ""}` : ""}`];
  const out = [`  warning: ${noun}: ${what} ${builds.length === 1 ? "is" : "are"} not complete yet: ${r.why}. ${"lookups" in r && r.lookups ? r.lookups : `Until then ${incompleteText(builds)}`}`];
  if (r.state === "incomplete") for (const f of r.report?.failed.slice(0, 5) ?? []) out.push(`    ${f.shard}: ${f.error}`);
  out.push(r.state === "restart" || (r.state === "overtaken" && r.lookups) ? `    ember deploy --env ${env} builds it again, from the start` : r.state === "overtaken" ? "    the later deploy goes on with it" : `    ember index ready --env ${env} goes on where this stopped, and so does the next deploy`);
  return out;
}
