// `ember index status | lookup | ready | forget` (#248 slice 2c3, docs/design/routing.md §3.7 to §3.9): what an
// operator sees of an environment's global indexes, and of its projections (#249), and does about them. What a build is, and when it may count, is
// `global-indexes.ts` and `deploy/global-indexes.ts`: `status` asks the deploy's own rule (`whyNew`), so it says what the
// next deploy would do.

import { compareCodePoints, shardKindOf, type ProjectionTargetStatus } from "@freecorps/ember-server";
import { heldLock } from "./deploy-lease.ts";
import { layoutSecretMissing, whyNew } from "./deploy/global-indexes.ts";
import { preflightSupport } from "./deploy/preflight.ts";
import { ACCEPT_MAX, acceptedText, type BucketIndex, type BuildRecord, bucketsKnowing, countsIn, erasingBuckets, finishBuilds, forgetInBuckets, type GidxArmAnswer, incompleteText, type IndexRef, inspectBuckets, nounOf, readBuilds, refsOf, type Served } from "./global-indexes.ts";
import type { RegistryExec } from "./directory-registry.ts";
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
const lostIn = (n: number, build: number) => `${plural(n, "index bucket")} ${n === 1 ? "does" : "do"} not have the build ${build} any more: ${n === 1 ? "it" : "they"} lost ${n === 1 ? "its" : "their"} data`;
const rebuildIt = (index: string, env: string) => `ember deploy --env ${env} --rebuild-index ${index}`;
/** The first names, and how many more `status --json` has. */
const someOf = (names: readonly string[], k = 5) => `${names.slice(0, k).join(", ")}${names.length > k ? ` and ${names.length - k} more (all of them: ember index status --json)` : ""}`;
const place = (o: Pick<IndexCommand, "project" | "env">) => `${o.project}/${o.env}`;

// ------------------------------------------------------------------ status

/** The table of `global:main` that a projection's `to` asks for, as it says itself. `why`: nobody can say. */
export type TargetStatus = Omit<ProjectionTargetStatus, "proj"> | { why: string };
export type IndexStatus = {
  index: string;
  id: string;
  /** `building`: every shard has to be asked. `incomplete`: it needs something else (`why`). `removed`: the schema lost it. */
  state: "complete" | "building" | "incomplete" | "removed";
  /** The registry's last build; 0: none. */
  build: number;
  /** Why it is not complete, the first cause first. */
  why: string[];
  /** Index buckets that call a lookup complete all the same, although `why` says that it is not. */
  stale: number;
  /** Shards that said more of their rows is coming (some of them). */
  holding: string[];
  /** Every shard accepted as missing (`ember index ready --accept-missing --yes`), and every one that the last `--accept-missing` listed. */
  accepted: string[];
  offered: string[];
  /** Of a projection, some of its shards: `without` have no row of `version`, and each keeps it from being complete; `failing` keep one of before while their `map` fails. */
  projection?: { version: number; shard: string; without: string[]; failing: string[]; target?: TargetStatus };
  /** The command that goes on from here. */
  next: string | null;
};
export type IndexesStatus = { indexes: IndexStatus[]; buckets: number; warnings: string[] };

/** The global indexes and the projections of the version in service; null: its Worker has no layout of the shard catalog's buckets. */
async function inService(o: Pick<IndexCommand, "target">): Promise<IndexRef[] | null> {
  try {
    return refsOf(await adminRequest<Parameters<typeof refsOf>[0]>(o.target, "POST", "/api/_ember/directory/buckets", { limit: 1, ops: [] }));
  } catch (e) {
    if (e instanceof AdminApiError && e.code === "not_bucketed") return null;
    throw e;
  }
}

/** What `global:main` says of the tables of projections, by the projection's id. */
async function targetsOfMain(o: Pick<IndexCommand, "target">): Promise<(id: string) => TargetStatus> {
  try {
    const said = (await adminRequest<{ shard: { projectionTargets?: ProjectionTargetStatus[] | null } }>(o.target, "GET", "/api/_ember/inspect?shard=global%3Amain")).shard.projectionTargets;
    return (id) => {
      const t = said?.find((x) => x.proj === id);
      if (!t) return { why: "global:main has not read an index bucket yet" };
      const { proj: _proj, ...status } = t;
      return status;
    };
  } catch (e) {
    if (e instanceof AdminApiError && (e.status === 401 || e.status === 403)) throw e;
    return () => ({ why: `global:main does not answer (${(e as Error).message})` });
  }
}

export async function indexStatus(o: IndexCommand): Promise<IndexesStatus> {
  const now = (o.now ?? Date.now)();
  const records = await readBuilds(o.exec, o.project, o.env);
  const since = [...new Set([...records.values()].flatMap((r) => r.liveSince ?? []))];
  let unsure: string | null = null;
  const live = await o.served(since).catch((e: unknown) => ((unsure = (e as Error).message), o.served([])));
  // One that has no build yet, or whose registry was lost, is known to the version in service alone.
  const version = await inService(o);
  const main = await adminRequest<GidxArmAnswer>(o.target, "POST", "/api/_ember/directory/arm", { shard: "global:main" });
  const warnings: string[] = [];
  const lock = await heldLock(o.exec, o.project, o.env);
  if (lock) warnings.push(lock);
  if (main.blocked === "layout_secret") warnings.push(layoutSecretMissing(o.env).replace(/^warning: /, ""));
  const deploy = `ember deploy --env ${o.env}`;
  if (!version) {
    // Without the layout the Worker reaches no bucket, so nobody can say more, and no lookup is answered.
    const kept = [...records.values()].filter((r) => r.build > r.removed).sort((a, b) => (a.name < b.name ? -1 : 1));
    if (kept.length && !main.blocked) warnings.push("the Worker in service has no layout of the shard catalog's buckets (EMBER_DIR_LAYOUT), where global indexes live");
    return { indexes: kept.map((r) => ({ index: r.name, id: r.id, state: "incomplete", build: r.build, why: ["the Worker in service does not reach the index buckets (above), so it answers no lookup"], stale: 0, holding: [], accepted: r.accepted, offered: r.offered ?? [], next: deploy })), buckets: 0, warnings };
  }
  const ids = [...new Set([...records.keys(), ...version.map((i) => i.id)])];
  const seen = await inspected(o, ids);
  if (seen.missed.length) warnings.push(`${seen.missed.length} of ${seen.n} index buckets did not answer (${some(seen.missed.map(String), 8)}): ${seen.error}. What they hold is not in this report`);
  const names = new Map<string, string>([...[...records.values()].map((r) => [r.id, r.name] as const), ...seen.indexes.map((i) => [i.id, i.name] as const)]);
  const targeted = new Set(seen.indexes.flatMap((x) => (x.projection?.to ? [x.id] : [])));
  const targetOf = targeted.size ? await targetsOfMain(o) : null;
  const out: IndexStatus[] = [];
  for (const [i, id] of ids.entries()) {
    const r = records.get(id);
    const index = names.get(id) ?? id;
    const at = seen.at.map((a) => a[i] ?? null);
    const s: IndexStatus = { index, id, state: "incomplete", build: r?.build ?? 0, why: [], stale: 0, holding: [...new Set(at.flatMap((x) => x?.holding ?? []))], accepted: r?.accepted ?? [], offered: r?.offered ?? [], next: null };
    const p = seen.indexes.find((x) => x.id === id)?.projection ?? r?.projection;
    if (p) s.projection = { version: p.version, shard: p.shard, without: at.flatMap((x) => x?.without ?? []).sort(compareCodePoints), failing: at.flatMap((x) => x?.failing ?? []).sort(compareCodePoints), ...(targetOf && targeted.has(id) ? { target: targetOf(id) } : {}) };
    if (!seen.indexes.some((x) => x.id === id)) {
      if (!r || r.removed < r.build) s.why.push("the version in service does not have it: a rollback, or a deploy made outside this CLI"), (s.next = deploy);
      else if (r.erased >= r.removed) continue;
      else s.state = "removed", s.why.push("not every index bucket was told to delete its entries, which no lookup reads"), (s.next = deploy);
      out.push(s);
      continue;
    }
    const from = r?.liveSince ? since.indexOf(r.liveSince) : -1;
    const spent = whyNew(r, live.versions[from] ?? null, { ...(p ? { secret: true, check: null, version: p.version } : { secret: seen.check !== null, check: seen.check }), unsure, doubt: live.doubts?.[from] ?? null });
    if (spent) {
      s.why.push(spent);
      s.next = deploy;
      s.stale = r ? at.filter((x) => countsIn(x, r, seen.check)).length : 0;
    } else if (r!.ready !== r!.build) {
      const w = r!.walk;
      s.state = "building";
      if (r!.accepted.length) {
        s.stale = at.filter((x) => countsIn(x, r!, seen.check)).length;
        s.why.push(acceptedText(r!, s.stale, seen.n));
      }
      s.why.push(w?.after || w?.failed.length ? `the shards were asked${w.after ? ` up to ${w.after}` : ""}; ${w.failed.length ? `${w.failed.length} not done: ${some(w.failed)}` : "all of those are done"}` : "its shards were not asked yet");
      s.next = `ember index ready ${index} --env ${o.env}`;
    } else {
      const lost = at.filter((x) => !countsIn(x, r!, seen.check)).length;
      if (lost) {
        s.why.push(lostIn(lost, r!.build));
        s.next = rebuildIt(index, o.env);
      }
      if (s.holding.length) {
        s.why.push(`shards that are still sending: ${some(s.holding)}`);
        s.next ??= `ember shards inspect ${s.holding[0]} --env ${o.env}`;
      }
      const shed = Math.max(0, ...at.map((x) => x?.shed ?? 0));
      const without = s.projection?.without ?? [];
      if (without.length) {
        s.why.push(`map fails in shards that have no row of version ${s.projection!.version}: ${some(without)}`);
        s.next ??= `ember shards inspect ${without[0]} --env ${o.env}`;
      }
      if (shed > now) s.why.push(`an index bucket refused a delivery; complete again at ${new Date(shed).toISOString()}, unless it refuses another`);
    }
    if (main.blocked && !(s.projection && main.blocked === "directory_secret")) s.why.unshift(main.blocked === "layout_secret" ? "global:main sends nothing (above)" : main.blocked === "directory_secret" ? "the Worker has no EMBER_DIRECTORY_SECRET" : "global:main knows no open bucket layout yet");
    if (!s.why.length) s.state = seen.missed.length ? "incomplete" : "complete";
    if (s.state === "incomplete" && !s.why.length) s.why.push("not every index bucket answered");
    out.push(s);
  }
  out.sort((a, b) => (a.index < b.index ? -1 : 1));
  return { indexes: out, buckets: seen.n, warnings };
}

/** `inspectBuckets`, with the reason when the deployed runtime does not know the operation. */
const inspected = (o: IndexCommand, ids: string[]) => level44(o.target, inspectBuckets(o, ids));
const level44 = <T>(target: AdminTarget, answer: Promise<T>): Promise<T> =>
  answer.catch(async (e: unknown) => {
    if (e instanceof AdminApiError && e.code === "bad_request" && (await preflightSupport(target)).level < 44) throw new Error("the deployed runtime cannot show its index buckets (it needs admin API level 44): update @freecorps/ember-runtime and deploy");
    throw e;
  });

const targetLines = (name: string, t: TargetStatus): string[] =>
  "why" in t
    ? [`    projection:${name} in global:main: ${t.why}`]
    : [
        `    projection:${name} in global:main: ${t.rows} of at most ${plural(t.maxRows, "row")}${t.waiting ? `, and ${plural(t.waiting, "index bucket")} still to be read` : ""}${t.complete ? "" : ": not complete"}`,
        ...(t.failing.length ? [`    global:main could not read ${t.failing.map((f) => `index bucket ${f.b} (${f.error})`).join(", ")}: it tries again by itself`] : []),
        ...(t.invalid.n ? [`    the table cannot take the row of ${plural(t.invalid.n, "shard")}, which is not what \`value\` says now: ${t.invalid.shards.join(", ")}${t.invalid.n > t.invalid.shards.length ? ", ..." : ""}. Raise the projection's \`version\` and deploy`] : []),
        ...(t.short ? [`    shards are missing there, since it was full (global:main's log names some). Raise maxRows (at most 10,000), or delete tenants: it takes them within a minute of having room`] : []),
      ];

export function statusLines(s: IndexesStatus, env: string): string[] {
  const out = s.warnings.map((w) => `warning: ${w}`);
  if (!s.indexes.length) out.push("no global index, and no projection");
  for (const x of s.indexes) {
    const build = x.build ? ` (build ${x.build})` : "";
    out.push(x.state === "complete" ? `${x.index}: complete${build}${x.accepted.length ? `, without the rows of ${plural(x.accepted.length, "shard")} that ${x.accepted.length === 1 ? "was" : "were"} accepted as missing: ${someOf(x.accepted)}` : ""}` : `${x.index}: ${x.state === "incomplete" ? "not complete" : x.state}${build}: ${x.why[0]}`);
    for (const w of x.why.slice(1)) out.push(`    also: ${w}`);
    const old = x.projection?.failing ?? [];
    if (old.length) out.push(`    map fails in shards that keep a row of before: ${some(old)}. ember shards inspect ${old[0]} --env ${env} says why`);
    if (x.projection?.target) out.push(...targetLines(x.index, x.projection.target));
    if (x.stale && !(x.state === "building" && x.accepted.length)) out.push(`    ${plural(x.stale, "index bucket")} still ${x.stale === 1 ? "calls" : "call"} its ${x.projection ? "answers" : "lookups"} complete, although rows may be missing. To end that now: ember index ready ${x.index} --env ${env}`);
    if (x.state === "building" && x.holding.length) out.push(`    still sending: ${some(x.holding)}`);
    if (x.state === "building" && x.offered.length) out.push(`    listed by the last --accept-missing: ${someOf(x.offered)}`);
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

export function lookupLines(p: LookupPage, env: string | null): string[] {
  const out = p.claimants.map((c) => `${c.shard}  ${c.ids.join(", ")}${c.more ? ", ..." : ""}`);
  // A page of entries that are void has none, and the next one may.
  if (!p.claimants.length) out.push(p.cursor ? "no shard on this page has the key; there are more pages" : p.complete ? "no shard says that it has this key" : "no shard that is known of has this key");
  out.push(p.complete ? "complete: every shard's rows count, but for commits of the last seconds" : `not complete: a shard may have the key and not be here. ember index status --env ${env ?? "<name>"} says why`);
  if (p.cursor) out.push(`more shards: --cursor ${p.cursor}`);
  return out;
}

// ------------------------------------------------------------------ ready

/**
 * Goes on with the builds under way, as a deploy does at its end, without a deploy; and takes `ready` back where a version
 * without the index served since. `acceptMissing` lists the shards that are not done, and with `yes` completes the index without
 * those that it listed. True: every index asked for is complete now, by `indexStatus`.
 */
export async function indexReady(o: IndexCommand & { index?: string; acceptMissing?: boolean; yes?: boolean; workingMs?: number }): Promise<boolean> {
  const { index, env } = o;
  if (o.acceptMissing && index === undefined) throw new Error("--accept-missing takes one index: ember index ready <index> --accept-missing");
  // Between its announcement and its version, a build of that deploy would look like one that no version names.
  const held = await heldLock(o.exec, o.project, env);
  if (held) throw new Error(held);
  const records = [...(await readBuilds(o.exec, o.project, env)).values()];
  // One that was removed counts as long as the version in service has it: its build is spent, and lookups may still use it.
  const live = index === undefined ? await inService(o) : null;
  let asked = index === undefined ? records.filter((r) => r.build && (r.build > r.removed || live?.some((i) => i.id === r.id))) : records.filter((r) => r.name === index);
  if (index !== undefined && !asked.length) throw new Error(`${place(o)} has no build of ${index}${records.length ? ` (it has ${[...new Set(records.map((r) => r.name))].join(", ")})` : ""}: ember deploy begins one`);
  if (index !== undefined && asked.length > 1) {
    // The name had other fields before. What counts is the one in service, or the last one that was.
    const now = new Set((await inService(o))?.map((i) => i.id));
    const serving = asked.filter((r) => now.has(r.id));
    asked = serving.length ? serving : [asked.reduce((a, b) => (Math.max(b.build, b.removed) > Math.max(a.build, a.removed) ? b : a))];
  }
  if (!asked.length) {
    o.log(live?.length ? `no build to go on with. ember index status --env ${env} says what the version in service has` : "no global index, and no projection");
    return !live?.length;
  }
  if (o.acceptMissing && o.yes && !asked[0]!.offered && !asked[0]!.accepted.length) throw new Error(`nothing was accepted: --yes takes the shards that ${acceptCommand(index!, env)} listed, and it has listed none for the build in service. Run that first`);
  const since = [...new Set(asked.flatMap((r) => r.liveSince ?? []))];
  const s = await o.served(since);
  const open = asked.filter((r) => {
    const from = r.liveSince === null ? -1 : since.indexOf(r.liveSince);
    return r.ready !== r.build || r.removed > r.build || !s.versions[from]?.every((v) => v.builds[r.id] === r.build) || !!s.doubts?.[from];
  });
  const before = asked.filter((r) => !open.includes(r));
  const finished = !open.length || (await finishOpen(o, open));
  const check = finished ? asked : before;
  if (!check.length) return false;
  // The registry says that these got their `ready`. What a lookup says now is for the buckets and the shards.
  const now = await indexStatus(o).catch((e: unknown) => e as Error);
  if (now instanceof Error) {
    o.log(`${(before.length ? before : open).map((r) => r.name).join(", ")}: not checked: ${now.message}`);
    return finished && !before.length;
  }
  let complete = finished;
  for (const w of now.warnings) o.log(`warning: ${w}`);
  for (const r of check) {
    const x = now.indexes.find((i) => i.id === r.id);
    if (x?.state !== "complete") complete = false;
    if (!x) o.log(`${r.name}: not complete: the version in service does not have it`);
    else if (x.state !== "complete") for (const l of statusLines({ ...now, warnings: [], indexes: [x] }, env)) o.log(l);
    else if (before.includes(r)) o.log(`${r.name}: the build ${r.build} is complete already${x.accepted.length ? `, but for ${plural(x.accepted.length, "shard")} accepted as missing` : ""}`);
  }
  return complete;
}

const acceptCommand = (index: string, env: string) => `ember index ready ${index} --env ${env} --accept-missing`;

/** The walk and `ready` for `open`, and what the operator does if it did not end. */
async function finishOpen(o: Parameters<typeof indexReady>[0], open: readonly BuildRecord[]): Promise<boolean> {
  const names = open.map((r) => r.name).join(", ");
  const r = await finishBuilds({ ...o, builds: open.map(({ id, name, build, projection }) => ({ id, name, build, ...(projection ? { projection } : {}) })), ...(o.acceptMissing ? { accept: o.yes ? "yes" : "offer" } : {}) });
  if (r.state === "ready") {
    // What is not complete all the same is said by the status, which `indexReady` reads next.
    o.log(`${names}: ${r.rowless ? "built" : "complete"} (${plural(r.shards, "shard")} asked)${r.accepted ? `, without the rows of ${plural(r.accepted.length, "shard")}: ${someOf(r.accepted, 20)}` : ""}`);
    if (r.accepted) o.log(`    ${open[0]!.projection ? "An answer may say complete: true without them" : "A lookup may say that nobody has a key that one of them has"}. Each sends its rows by itself once it works again`);
    return true;
  }
  const ended = (r.state !== "restart" && r.complete) || [];
  if (ended.length) o.log(`${ended.join(", ")}: another run ${r.rowless ? "built" : "completed"} ${ended.length > 1 ? "them" : "it"}${r.state === "overtaken" ? ` (${r.why})` : ""}`);
  const left = open.filter((x) => !ended.includes(x.name)).map((x) => x.name);
  if (!left.length) return true;
  o.log(`${left.join(", ")}: not complete: ${r.why}. ${r.lookups ?? `Until then ${incompleteText(open)}`}`);
  if (r.state !== "incomplete") return o.log(`    next: ember deploy --env ${o.env}`), false;
  const failed = r.report?.failed ?? [];
  for (const f of failed.slice(0, 20)) o.log(`    ${f.shard}: ${f.error}`);
  const them = failed.length === 1 ? "it" : "them";
  const accept = acceptCommand(o.index ?? left[0]!, o.env);
  if (failed.length > 20) o.log(`    and ${failed.length - 20} more${r.offered ? ": ember index status --json has all of them" : ""}`);
  if (r.offered) o.log(`    nothing was accepted. ${accept} --yes completes ${open[0]!.projection ? `the projection without ${them}, and its answers may then say complete: true` : `the index without the rows of ${them}, and a lookup may then say that nobody has a key that is there`}`);
  else if (!failed.length || r.report!.stopped !== undefined || r.report!.incomplete) o.log("    next: run this again");
  else if (failed.length > ACCEPT_MAX) o.log(`    next: repair them and run this again. More than ${ACCEPT_MAX} shards cannot be accepted as missing`);
  else o.log(`    next: repair ${them} and run this again, or go on without the rows of ${them}: ${accept} lists ${them} to be accepted`);
  return false;
}

// ------------------------------------------------------------------ forget

/** How long the command waits for the buckets to delete, and between two questions. */
const ERASE_MS = 10 * 60_000;
const ERASE_STEP_MS = [1_000, 2_000, 5_000, 10_000];

export interface ForgetCommand extends Pick<IndexCommand, "target" | "sleep" | "now" | "log"> {
  /** The shard catalog's names: a call to any other would create the shard. */
  known(): Promise<string[]>;
  env: string | null;
}

/** The global indexes and projections in whose tables the shard has rows, and the changes it still has to send; `why`: it does not say. */
async function rowsOf(o: ForgetCommand, shard: string): Promise<{ rows: string[]; waiting: number } | { why: string }> {
  if (!(await o.known()).includes(shard)) return { why: "the shard catalog does not have it, so it was not asked" };
  // A shard says nothing of the projections of another kind.
  const indexes = ((await inService(o)) ?? []).filter((i) => !i.projection || i.projection.shard === shardKindOf(shard));
  let said: Array<{ index: string; rows?: boolean; waiting: number }>;
  try {
    const { globalIndexes = [], projections = [] } = (await adminRequest<{ shard: { globalIndexes?: typeof said; projections?: Array<{ projection: string; rows: boolean; due: number | null }> } }>(o.target, "GET", `/api/_ember/inspect?shard=${encodeURIComponent(shard)}`)).shard;
    said = [...globalIndexes, ...projections.map((p) => ({ index: p.projection, rows: p.rows, waiting: p.due === null ? 0 : 1 }))];
  } catch (e) {
    if (e instanceof AdminApiError && (e.status === 401 || e.status === 403)) throw e;
    return { why: `it does not answer (${(e as Error).message})` };
  }
  if (!indexes.every((i) => said.some((x) => x.index === i.name && typeof x.rows === "boolean"))) return { why: "it does not say whether it has rows (it refuses its schema or its data, for example)" };
  return { rows: said.filter((x) => x.rows).map((x) => x.index), waiting: said.reduce((n, x) => n + x.waiting, 0) };
}

/** Makes every index bucket forget a shard without rows, or one that cannot say. True: its entries and its name are gone from all of them. */
export async function indexForget(o: ForgetCommand, shard: string, yes: boolean): Promise<boolean> {
  const rebuild = (index = "<table.index>") => `ember deploy --env ${o.env ?? "<name>"} --rebuild-index ${index}`;
  // Before anything else: a runtime that cannot say who is known cannot say that it ended either.
  const known = await level44(o.target, bucketsKnowing(o, shard));
  const has = await rowsOf(o, shard);
  if ("rows" in has && has.rows.length) {
    // An index is named by its table: `table.index`.
    const indexed = has.rows.some((x) => x.includes("."));
    const missed = known.had || known.missed.length || has.waiting ? "" : `. No index bucket knows it now, so lookups miss those rows already, unless it is about to send them: ${rebuild(has.rows[0])} repairs that`;
    throw new Error(`${shard} answers and has rows of ${has.rows.join(", ")}: if the index buckets forgot it, ${indexed ? "a lookup would say that nobody has a key that is there" : "the projection would have no row of it"}. Delete its rows, which deletes ${indexed ? "their entries" : "that row"}, and run this again; nothing was forgotten${missed}`);
  }
  if ("rows" in has && has.waiting) throw new Error(`${shard} has no rows, and ${plural(has.waiting, "change")} that it has not sent to the index buckets yet: they would know it again. Run this again in a while (ember shards inspect ${shard} says why its calls fail, if they do); nothing was forgotten`);
  const risk = "why" in has ? ` ${shard}: ${has.why}. If it has rows, a lookup may then say that nobody has a key that is there, until the shard writes to the index again or the index is built again: ${rebuild()}.` : "";
  if (!yes) throw new Error(`every index bucket forgets ${shard}: no lookup finds it, and its entries and its name are deleted.${risk} Its own rows stay, and if it writes to a global index again it sends them again. Run it with --yes`);
  if (risk) o.log(`warning:${risk}`);
  const projections = ((await inService(o)) ?? []).some((i) => i.projection);
  const r = await forgetInBuckets(o, shard);
  o.log(`${shard}: ${r.had ? `${plural(r.had, "index bucket")} knew it, and no lookup finds it there any more` : "no index bucket knew it"}`);
  if (!r.had && !r.missed.length) return true;
  const gone = await erased(o, shard, r);
  // A row that came after the first question, and that a bucket heard of before it forgot: the shard sends it no more.
  const now = await rowsOf(o, shard);
  if ("rows" in now && now.rows.length) {
    for (const index of now.rows) o.log(`warning: ${shard} has rows of ${index} now, written since this command began: lookups may miss them and still say complete: true. Build the index again: ${rebuild(index)}`);
    return false;
  }
  if ("rows" in now && now.waiting) return o.log(`${shard}: it wrote meanwhile, and has ${plural(now.waiting, "change")} to send: the index buckets will know it again. Run this again`), false;
  if ("why" in now && !risk) return o.log(`warning: ${shard} had no rows before, and now nobody can say: ${now.why}. Run this again`), false;
  if (gone) o.log(`${shard}: its entries and its name are deleted from every index bucket${projections ? " (a projection keeps the name for an hour, against calls that come late)" : ""}. Cloudflare keeps 30 days of a Durable Object's history, which nobody can shorten, and the shard catalog still has the name`);
  return gone;
}

/** Waits until every bucket has deleted what it was told to forget, and says why not. */
async function erased(o: ForgetCommand, shard: string, r: { missed: number[]; error: string | null }): Promise<boolean> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const again = (x: { missed: number[]; error: string | null }) => (o.log(`warning: ${plural(x.missed.length, "index bucket")} did not answer (${some(x.missed.map(String), 8)}): ${x.error}. Run this again`), false);
  if (r.missed.length) return again(r);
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
  const back = await bucketsKnowing(o, shard);
  if (back.missed.length) return again(back);
  if (back.had) o.log(`${shard}: ${plural(back.had, "index bucket")} ${back.had === 1 ? "knows" : "know"} it again: it wrote to a global index meanwhile, so it is in use. Its entries from before are deleted`);
  return !back.had;
}
