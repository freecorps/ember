// `ember index status | lookup | ready | rebuild | forget` (#248 slice 2c3, docs/design/routing.md §3.7 to §3.9): what an
// operator sees of an environment's global indexes and does about them. What a build is, and when it may count, is
// `global-indexes.ts` and `deploy/global-indexes.ts`: `status` asks the deploy's own rule (`whyNew`), so it says what the
// next deploy would do.

import { heldLock } from "./deploy-lease.ts";
import { layoutSecretMissing, whyNew } from "./deploy/global-indexes.ts";
import { type BucketIndex, type BuildRecord, erasingBuckets, finishBuilds, forgetInBuckets, type GidxArmAnswer, inspectBuckets, readBuilds, type Served } from "./global-indexes.ts";
import type { RegistryExec } from "./directory-registry.ts";
import { FAILED_KEPT } from "./shard-walk.ts";
import { AdminApiError, adminRequest, type AdminTarget } from "./shards.ts";

export interface IndexCommand {
  exec: RegistryExec;
  project: string;
  env: string;
  target: AdminTarget;
  /** `servedVersions`. */
  served(since: readonly string[]): Promise<Served>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log(line: string): void;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const some = (names: readonly string[], k = 5) => `${names.slice(0, k).join(", ")}${names.length > k ? ", ..." : ""}`;
/** Whether a bucket (`x`: what it says of the index) has the last build of `r` as `ready`; one that lost its data does not. */
const counts = (x: BucketIndex | null, r: BuildRecord, check: string | null) => x !== null && r.build > 0 && x.ready >= r.build && x.since <= r.build && x.check === check;
const lostIn = (n: number, build: number) => `${plural(n, "index bucket")} ${n === 1 ? "does" : "do"} not have the build ${build} any more: ${n === 1 ? "it" : "they"} lost ${n === 1 ? "its" : "their"} data`;
const rebuildIt = (index: string, env: string) => `ember index rebuild ${index} --env ${env} --yes`;
const place = (o: Pick<IndexCommand, "project" | "env">) => `${o.project}/${o.env}`;

// ------------------------------------------------------------------ status

export type IndexStatus = {
  index: string;
  id: string;
  /** `building`: every shard has to be asked. `incomplete`: it needs something else (`why`). `removed`: the schema lost it. */
  state: "complete" | "building" | "incomplete" | "removed";
  /** The registry's last build; 0: none. */
  build: number;
  /** Why it is not complete, the first cause first. */
  why: string[];
  /** Index buckets that would still call a lookup complete, although `why` says that it is not. */
  stale: number;
  /** Shards that said more of their rows is coming (some of them). */
  holding: string[];
  /** Shards accepted as missing (`ember index ready --accept-missing`). */
  accepted: string[];
  /** The command that goes on from here. */
  next: string | null;
};
export type IndexesStatus = { indexes: IndexStatus[]; buckets: number; warnings: string[] };

export async function indexStatus(o: IndexCommand): Promise<IndexesStatus> {
  const now = (o.now ?? Date.now)();
  const records = await readBuilds(o.exec, o.project, o.env);
  const since = [...new Set([...records.values()].flatMap((r) => r.liveSince ?? []))];
  let unsure: string | null = null;
  const live = await o.served(since).catch((e: unknown) => ((unsure = (e as Error).message), o.served([])));
  // One that has no build yet, or whose registry was lost, is known to the version in service alone.
  const version = await adminRequest<{ indexes: Array<{ id: string }> }>(o.target, "POST", "/api/_ember/directory/buckets", { limit: 1, ops: [] });
  const ids = [...new Set([...records.keys(), ...version.indexes.map((i) => i.id)])];
  const seen = await inspected(o, ids);
  const warnings: string[] = [];
  if (seen.missed.length) warnings.push(`${seen.missed.length} of ${seen.n} index buckets did not answer (${some(seen.missed.map(String), 8)}): ${seen.error}. What they hold is not in this report`);
  const lock = await heldLock(o.exec, o.project, o.env);
  if (lock) warnings.push(lock);
  const main = await adminRequest<GidxArmAnswer>(o.target, "POST", "/api/_ember/directory/arm", { shard: "global:main" });
  if (main.blocked === "layout_secret") warnings.push(layoutSecretMissing(o.env).replace(/^warning: /, ""));

  const deploy = `ember deploy --env ${o.env}`;
  const names = new Map<string, string>([...[...records.values()].map((r) => [r.id, r.name] as const), ...seen.indexes.map((i) => [i.id, i.name] as const)]);
  const out: IndexStatus[] = [];
  for (const [i, id] of ids.entries()) {
    const r = records.get(id);
    const index = names.get(id) ?? id;
    const at = seen.at.map((a) => a[i] ?? null);
    const s: IndexStatus = { index, id, state: "incomplete", build: r?.build ?? 0, why: [], stale: 0, holding: [...new Set(at.flatMap((x) => x?.holding ?? []))], accepted: [], next: null };
    if (!seen.indexes.some((x) => x.id === id)) {
      if (!r || r.removed < r.build) s.why.push("the version in service does not have it: a rollback, or a deploy made outside this CLI"), (s.next = deploy);
      else if (r.erased >= r.removed) continue;
      else s.state = "removed", s.why.push("not every index bucket was told to delete its entries, which no lookup reads"), (s.next = deploy);
      out.push(s);
      continue;
    }
    const served = r?.liveSince ? (live.versions[since.indexOf(r.liveSince)] ?? null) : null;
    const spent = whyNew(r, served, { secret: seen.check !== null, check: seen.check, unsure });
    if (spent) {
      s.why.push(spent);
      s.next = deploy;
      s.stale = r ? at.filter((x) => counts(x, r, seen.check)).length : 0;
    } else if (r!.ready !== r!.build) {
      const w = r!.walk;
      s.state = "building";
      s.why.push(w?.after || w?.failed.length ? `the shards were asked${w.after ? ` up to ${w.after}` : ""}; ${w.failed.length ? `${w.failed.length} not done: ${some(w.failed)}` : "all of those are done"}` : "its shards were not asked yet");
      s.next = `ember index ready ${index} --env ${o.env}`;
    } else {
      s.accepted = r!.walk?.failed ?? [];
      const lost = at.filter((x) => !counts(x, r!, seen.check)).length;
      if (lost) {
        s.why.push(lostIn(lost, r!.build));
        s.next = rebuildIt(index, o.env);
      }
      if (s.holding.length) {
        s.why.push(`shards that are still sending: ${some(s.holding)}`);
        s.next ??= `ember shards inspect ${s.holding[0]} --env ${o.env}`;
      }
      const shed = Math.max(0, ...at.map((x) => x?.shed ?? 0));
      if (shed > now) s.why.push(`an index bucket refused a delivery; complete again at ${new Date(shed).toISOString()}, unless it refuses another`);
    }
    if (main.blocked) s.why.unshift(main.blocked === "layout_secret" ? "global:main sends nothing (above)" : main.blocked === "directory_secret" ? "the Worker has no EMBER_DIRECTORY_SECRET" : "global:main knows no open bucket layout yet");
    if (!s.why.length) s.state = seen.missed.length ? "incomplete" : "complete";
    if (s.state === "incomplete" && !s.why.length) s.why.push("not every index bucket answered");
    out.push(s);
  }
  out.sort((a, b) => (a.index < b.index ? -1 : 1));
  return { indexes: out, buckets: seen.n, warnings };
}

/** `inspectBuckets`, with the reason when the deployed runtime does not know the operation. */
async function inspected(o: IndexCommand, ids: string[]) {
  try {
    return await inspectBuckets(o, ids);
  } catch (e) {
    if (e instanceof AdminApiError && ids.length && e.code === "bad_request") throw new Error("the deployed runtime cannot show its index buckets (it needs admin API level 44): update @freecorps/ember-runtime and deploy");
    throw e;
  }
}

export function statusLines(s: IndexesStatus, env: string): string[] {
  const out = s.warnings.map((w) => `warning: ${w}`);
  if (!s.indexes.length) out.push("no global index");
  for (const x of s.indexes) {
    const build = x.build ? ` (build ${x.build})` : "";
    out.push(x.state === "complete" ? `${x.index}: complete${build}${x.accepted.length ? `, without the rows of ${x.accepted.length < FAILED_KEPT ? "" : "at least "}${plural(x.accepted.length, "shard")} that ${x.accepted.length === 1 ? "was" : "were"} accepted as missing: ${some(x.accepted)}` : ""}` : `${x.index}: ${x.state === "incomplete" ? "not complete" : x.state}${build}: ${x.why[0]}`);
    for (const w of x.why.slice(1)) out.push(`    also: ${w}`);
    if (x.stale) out.push(`    ${plural(x.stale, "index bucket")} still ${x.stale === 1 ? "calls" : "call"} its lookups complete, although rows may be missing. To end that now: ember index ready ${x.index} --env ${env}`);
    if (x.state === "building" && x.holding.length) out.push(`    still sending: ${some(x.holding)}`);
    if (x.next) out.push(`    next: ${x.next}`);
  }
  return out;
}

// ------------------------------------------------------------------ lookup

export type LookupPage = { claimants: Array<{ shard: string; ids: string[]; more: boolean }>; cursor: string | null; complete: boolean };

/** The key as the command line has it: a JSON array with a value for every field. Never repeated in an error. */
export function keyOf(text: string): unknown[] {
  let key: unknown;
  try {
    key = JSON.parse(text);
  } catch {
    key = null;
  }
  if (!Array.isArray(key)) throw new Error(`the key is a JSON array with a value for every field of the index, for example '["a@example.com"]'`);
  return key;
}

export const indexLookup = (target: AdminTarget, index: string, key: readonly unknown[], cursor: string | null): Promise<LookupPage> =>
  adminRequest<LookupPage>(target, "POST", "/api/_ember/directory/lookup", { index, key, ...(cursor === null ? {} : { cursor }) });

export function lookupLines(index: string, p: LookupPage): string[] {
  const out = p.claimants.map((c) => `${c.shard}  ${c.ids.join(", ")}${c.more ? ", ..." : ""}`);
  if (!p.claimants.length) out.push(p.complete ? "no shard says that it has this key" : "no shard that is known of has this key");
  out.push(p.complete ? "complete: every shard's rows count, but for commits of the last seconds" : `not complete: a shard may have the key and not be here. ember index status ${index} says why`);
  if (p.cursor) out.push(`more shards: --cursor ${p.cursor}`);
  return out;
}

// ------------------------------------------------------------------ ready

/**
 * Goes on with the builds under way, as a deploy does at its end, without a deploy; and takes `ready` back where a version
 * without the index served since. True: every index asked for is complete now.
 */
export async function indexReady(o: IndexCommand & { index?: string; acceptMissing?: boolean; yes?: boolean; workingMs?: number }): Promise<boolean> {
  if (o.acceptMissing && o.index === undefined) throw new Error("--accept-missing takes one index: ember index ready <index> --accept-missing --yes");
  // Between its announcement and its version, a build of that deploy would look like one that no version names.
  const held = await heldLock(o.exec, o.project, o.env);
  if (held) throw new Error(held);
  const records = [...(await readBuilds(o.exec, o.project, o.env)).values()];
  const asked = o.index === undefined ? records.filter((r) => r.build > r.removed) : records.filter((r) => r.name === o.index);
  if (o.index !== undefined && !asked.length) throw new Error(`${place(o)} has no build of ${o.index}${records.length ? ` (it has ${records.map((r) => r.name).join(", ")})` : ""}: ember deploy begins one`);
  const since = [...new Set(asked.flatMap((r) => r.liveSince ?? []))];
  const s = await o.served(since);
  const open = asked.filter((r) => {
    const served = r.liveSince === null ? null : s.versions[since.indexOf(r.liveSince)];
    return r.ready !== r.build || r.removed > r.build || !served?.every((v) => v.builds[r.id] === r.build);
  });
  // The registry says that these got their `ready`. A bucket that lost its data since has it no more, and no walk gives it back.
  const given = asked.filter((r) => !open.includes(r));
  let complete = true;
  const seen = given.length ? await inspected(o, given.map((r) => r.id)) : null;
  for (const [i, r] of given.entries()) {
    const lost = seen!.at.filter((a) => !counts(a[i] ?? null, r, seen!.check)).length;
    if (!lost && !seen!.missed.length) {
      o.log(`${r.name}: the build ${r.build} is complete already${r.walk?.failed.length ? `, but for ${plural(r.walk.failed.length, "shard")} accepted as missing` : ""}`);
      continue;
    }
    complete = false;
    if (lost) o.log(`${r.name}: not complete: ${lostIn(lost, r.build)}\n    next: ${rebuildIt(r.name, o.env)}`);
    else o.log(`${r.name}: ${plural(seen!.missed.length, "index bucket")} did not answer (${some(seen!.missed.map(String), 8)}): ${seen!.error}. Run this again`);
  }
  if (!open.length) return complete;
  const names = open.map((r) => r.name).join(", ");
  const r = await finishBuilds({ ...o, builds: open.map(({ id, name, build }) => ({ id, name, build })), acceptMissing: o.acceptMissing === true && o.yes === true });
  if (r.state === "ready") {
    o.log(`${names}: complete (${plural(r.shards, "shard")} asked)${r.accepted ? `, without the rows of ${plural(r.accepted.length, "shard")}:` : ""}`);
    for (const f of r.accepted ?? []) o.log(`    ${f.shard}: ${f.error}`);
    if (r.accepted) o.log("    A lookup may say that nobody has a key that one of them has. Each sends its rows by itself once it works again");
    return complete;
  }
  o.log(`${names}: not complete: ${r.why}. ${"lookups" in r && r.lookups ? r.lookups : "Until then a lookup that finds nobody says complete: false"}`);
  if (r.state !== "incomplete") return o.log(`    next: ember deploy --env ${o.env}`), false;
  const failed = r.report?.failed ?? [];
  for (const f of failed.slice(0, 20)) o.log(`    ${f.shard}: ${f.error}`);
  if (failed.length > 20) o.log(`    and ${failed.length - 20} more`);
  const them = failed.length === 1 ? "it" : "them";
  if (!failed.length || r.report!.stopped !== undefined || r.report!.incomplete) o.log("    next: run this again");
  else if (o.acceptMissing) o.log(`    nothing was accepted. With --yes the index is complete without the rows of ${them}, and a lookup may say that nobody has a key that is there`);
  else o.log(`    next: repair ${them} and run this again, or go on without the rows of ${them}: ember index ready ${o.index ?? open[0]!.name} --env ${o.env} --accept-missing --yes`);
  return false;
}

// ------------------------------------------------------------------ rebuild

export interface RebuildDeps extends Pick<IndexCommand, "exec" | "project" | "env" | "log"> {
  /** The versions with traffic. */
  active(): Promise<string[]>;
  /** `ember deploy` with a new build of `names`; refused unless its bundle is `bundleHash` and `version` is still in service. */
  deploy(o: { names: string[]; bundleHash: string; version: string }): Promise<void>;
}

/** A new build of an index from the code in service: for a bucket that lost its data, or any doubt. */
export async function indexRebuild(o: RebuildDeps, index: string, yes: boolean): Promise<void> {
  const known = [...(await readBuilds(o.exec, o.project, o.env)).values()].map((r) => r.name);
  if (!known.includes(index)) throw new Error(`${place(o)} never had a build of ${index}${known.length ? ` (it has ${known.join(", ")})` : ""}: ember deploy begins one`);
  if (!yes) throw new Error(`a rebuild of ${index} deploys the code in service twice, which restarts every Durable Object, and then asks every shard for its rows. Until that ends, a lookup that finds nobody says complete: false. Run it with --yes`);
  const active = await o.active();
  if (active.length !== 1) throw new Error(`${place(o)}: ${active.length ? "the traffic is split between versions" : "no version is in service"}; deploy first`);
  const hash = async (where: string, ...p: unknown[]) => {
    const h = (await o.exec(`SELECT bundle_hash FROM deployments WHERE project = ? AND env = ? AND bundle_hash IS NOT NULL ${where} ORDER BY id DESC LIMIT 1`, o.project, o.env, ...p))[0]?.bundle_hash;
    return typeof h === "string" ? h : null;
  };
  const own = await hash("AND version_id = ?", active[0]);
  // A secret written since the last deploy makes a version of its own, with the same code.
  const bundleHash = own ?? (await hash(""));
  if (!bundleHash) throw new Error(`${place(o)}: this CLI deployed nothing here yet, so it cannot tell which code is in service; run ember deploy first`);
  if (!own) o.log(`the version in service (${active[0]!.slice(0, 8)}) is not one that this CLI uploaded (a secret changed since, for example): taking its code to be the last deploy's`);
  await o.deploy({ names: [index], bundleHash, version: active[0]! });
}

// ------------------------------------------------------------------ forget

/** How long the command waits for the buckets to delete, and between two questions. */
const ERASE_MS = 10 * 60_000;
const ERASE_STEP_MS = [1_000, 2_000, 5_000, 10_000];

/** Makes every index bucket forget a shard. True: its entries and its name are gone from all of them. */
export async function indexForget(o: Pick<IndexCommand, "target" | "sleep" | "now" | "log">, shard: string, yes: boolean): Promise<boolean> {
  if (!yes) throw new Error(`every index bucket forgets ${shard}: no lookup finds it, and its entries and its name are deleted. Its own rows stay, and if it writes to a global index again it sends them again. Run it with --yes`);
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const r = await forgetInBuckets(o, shard);
  o.log(`${shard}: ${r.had ? `${plural(r.had, "index bucket")} knew it, and no lookup finds it there any more` : "no index bucket knew it"}`);
  if (r.missed.length) {
    o.log(`warning: ${plural(r.missed.length, "index bucket")} did not answer (${some(r.missed.map(String), 8)}): ${r.error}. Run this again`);
    return false;
  }
  if (!r.had) return true;
  const until = now() + ERASE_MS;
  for (let i = 0; ; i++) {
    const left = await erasingBuckets(o);
    if (!left) break;
    if (now() >= until) {
      o.log(`${plural(left, "index bucket")} ${left === 1 ? "is" : "are"} still deleting; it goes on by itself, and this command, run again, says when it ended`);
      return false;
    }
    await sleep(ERASE_STEP_MS[Math.min(i, ERASE_STEP_MS.length - 1)]!);
  }
  o.log(`${shard}: its entries and its name are deleted from every index bucket. Cloudflare keeps 30 days of a Durable Object's history, which nobody can shorten, and the shard catalog still has the name`);
  return true;
}
