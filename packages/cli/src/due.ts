// The arm walk of due indexes (#247, docs/design/due-indexes.md §6.1), and the operator's commands over one shard's due
// rows (§10: `ember due ls | parked | retry`). A shard arms its alarm for a new `.due()` binding
// when it boots the version that has it, so one that is idle with rows already due sleeps on after a deploy. The walk
// sends every shard of the environment `POST /api/_ember/due/arm`, which boots it. `ember deploy` runs it for the
// bindings no complete walk has covered yet; `ember due arm` runs it by hand, and `--resume` continues one that stopped.
// What was armed, and how far a walk went, is one row per environment in the registry (`due_armed`), so any machine that
// deploys goes on from it.

import { compareCodePoints } from "@freecorps/ember-server";
import { runtimeCatalog, wholeCatalog } from "./catalog.ts";
import { catalogProblems } from "./deploy/preflight.ts";
import { directoryLosses } from "./directory-losses.ts";
import { AdminApiError, adminRequest, type AdminTarget } from "./shards.ts";

/** Shards per second (`--due-arm-rate`, `ember due arm --rate`). */
export const DUE_ARM_RATE = 50;
/** Calls in flight at once: a shard that hangs holds one of them, not the walk. */
const IN_FLIGHT = 100;
/** A walk whose first shards all fail stops after this many: what fails them is not theirs alone. */
const ALL_FAILED = 100;
/** The names of shards still to ask that the registry keeps. */
export const DUE_FAILED_KEPT = 500;
/** The progress is printed and recorded once per this many seconds' worth of shards. */
const REPORT_S = 10;
/** The waits before the walk asks again the shards that could not be reached or ran an older version. */
const RETRY_MS = [2_000, 5_000, 15_000];
/** How long the walk waits for the deployed version to answer (route propagation). */
const LIVE_MS = 60_000;

type Exec = (sql: string, ...params: unknown[]) => Promise<Array<Record<string, unknown>>>;

/** `POST /api/_ember/due/arm`'s answer (runtime `DueArmAnswer`, redeclared). */
export type DueArmAnswer = { shard: string; bindings: string[]; armed: number | null; refused: { code: string; message: string } | null; /** From level 40. */ parked?: Record<string, number> };

/** The due bindings a schema manifest declares (`DueSpec.binding`), sorted. */
export function dueBindingKeys(schema: { tables?: Record<string, unknown> } | undefined): string[] {
  const out: string[] = [];
  for (const t of Object.values(schema?.tables ?? {})) for (const d of (t as { due?: ReadonlyArray<{ binding: string }> }).due ?? []) out.push(d.binding);
  return out.sort(compareCodePoints);
}

// ------------------------------------------------------------------ what was armed (registry)

/** How far a walk that did not finish went: every shard up to `after` is armed for `bindings`, except `failed`. */
export type DueWalk = { bindings: string[]; after: string | null; failed: string[] };
/**
 * An environment's row of `due_armed`. It holds for `versionId` alone: a deploy that keeps a binding stamps it again
 * (`stampDeployed`), so a version this registry did not see in between (a rollback made elsewhere) is never trusted.
 */
export type DueRecord = { versionId: string; armed: string[]; walk: DueWalk | null };

const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export async function readDueRecord(exec: Exec, project: string, env: string): Promise<DueRecord | null> {
  const [r] = await exec("SELECT version_id, state FROM due_armed WHERE project = ? AND env = ?", project, env);
  if (!r) return null;
  const s = JSON.parse(String(r.state)) as { armed?: unknown; walk?: { bindings?: unknown; after?: unknown; failed?: unknown } | null };
  const w = s.walk;
  return {
    versionId: String(r.version_id),
    armed: names(s.armed),
    walk: w ? { bindings: names(w.bindings), after: typeof w.after === "string" ? w.after : null, failed: names(w.failed) } : null,
  };
}

/** Writes the row, only while its version is still the environment's: a walk another deploy overtook records nothing. */
export async function writeDueRecord(exec: Exec, project: string, env: string, r: DueRecord): Promise<void> {
  await exec(
    "INSERT INTO due_armed (project, env, version_id, state, at) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM environments WHERE project = ? AND env = ? AND version_id = ?) ON CONFLICT (project, env) DO UPDATE SET version_id = excluded.version_id, state = excluded.state, at = excluded.at",
    project, env, r.versionId, JSON.stringify({ armed: r.armed, walk: r.walk }), Date.now(), project, env, r.versionId,
  );
}

/** What `r` still says for `keys`: a binding the schema lost is forgotten, so its rows are armed again if it comes back. */
function keptFor(r: DueRecord, keys: readonly string[]): Pick<DueRecord, "armed" | "walk"> {
  const has = new Set(keys);
  const bindings = (r.walk?.bindings ?? []).filter((b) => has.has(b));
  return { armed: r.armed.filter((b) => has.has(b)), walk: r.walk && bindings.length ? { ...r.walk, bindings } : null };
}

/**
 * Read before the new version is live: the environment's row, if it holds for the version that is running. That version
 * must be the registry's last deploy and the only one Cloudflare serves (`active`): after a rollback made outside this
 * CLI, or while the two cannot be compared, shards may have run without a binding, and every shard is armed again.
 */
export async function armedBefore(o: { exec: Exec; project: string; env: string; active: () => Promise<string[]>; log(line: string): void }): Promise<DueRecord | null> {
  const again = (why: string, warn = false) => {
    o.log(`  ${warn ? "warning: " : ""}due indexes: ${why}: every shard is armed again`);
    return null;
  };
  let r: DueRecord | null;
  let recorded: unknown;
  try {
    r = await readDueRecord(o.exec, o.project, o.env);
    if (!r) return null;
    recorded = (await o.exec("SELECT version_id FROM environments WHERE project = ? AND env = ?", o.project, o.env))[0]?.version_id;
  } catch (e) {
    return again(`the registry's record of armed shards could not be read (${(e as Error).message})`, true);
  }
  if (r.versionId !== recorded) return again("the last deploy did not record what it armed");
  let active: string[];
  try {
    active = await o.active();
    if (!active.length) throw new Error("no deployment");
  } catch (e) {
    return again(`the active version could not be read (${(e as Error).message})`, true);
  }
  if (active.length > 1) return again("the running deployment is split between versions");
  if (active[0] !== r.versionId) return again(`the running version (${active[0]!.slice(0, 8)}) is not the last one deployed from here (${r.versionId.slice(0, 8)})`);
  return r;
}

/**
 * Once the deploy is recorded: the row for its version, with what `before` still says for the schema's bindings. `fresh`:
 * the Worker did not exist, so there is no shard asleep, and every one to come boots with the bindings.
 */
export async function stampDeployed(o: { exec: Exec; project: string; env: string; versionId: string | null; keys: readonly string[]; before: DueRecord | null; fresh: boolean; log(line: string): void }): Promise<Pick<DueRecord, "armed" | "walk">> {
  const kept = o.fresh ? { armed: [...o.keys], walk: null } : o.before ? keptFor(o.before, o.keys) : { armed: [], walk: null };
  if (o.versionId === null) return kept;
  try {
    await writeDueRecord(o.exec, o.project, o.env, { versionId: o.versionId, ...kept });
  } catch (e) {
    o.log(`  warning: due indexes: what was armed could not be recorded (${(e as Error).message}): the next deploy arms every shard again`);
  }
  return kept;
}

/** A deploy without its schema (a prebuilt input): its bindings are unknown, so the row goes. */
export async function forgetArmed(o: { exec: Exec; project: string; env: string; log(line: string): void }): Promise<void> {
  try {
    const gone = await o.exec("DELETE FROM due_armed WHERE project = ? AND env = ? RETURNING env", o.project, o.env);
    if (gone.length) o.log("  due indexes: this input has no schema, so the record of armed shards was cleared: the next deploy with .due() arms every shard again");
  } catch (e) {
    // The row holds for the version before this one alone, so a deploy after this one does not trust it either.
    o.log(`  warning: due indexes: the record of armed shards could not be cleared (${(e as Error).message})`);
  }
}

// ------------------------------------------------------------------ the walk

export interface DueArmWalk {
  target: AdminTarget;
  /** The bindings each shard must answer it arms for: one that runs an older version is asked again. */
  bindings: readonly string[];
  /** Every shard of the environment. */
  catalog(): Promise<string[]>;
  /** Why that list may miss shards ([]: it is complete). Then nothing is recorded: a shard not listed was not armed. */
  problems?(): Promise<string[]>;
  /** Where a walk that stopped goes on from. */
  from?: DueWalk | null;
  rate?: number;
  /** The progress to keep: about every `REPORT_S` seconds, and once at the end, also when the walk throws. */
  save?(p: Pick<DueWalk, "after" | "failed">): Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  /** Shards whose parked rows the report counts too when this walk does not arm them (it goes on from an earlier one). */
  countParked?: readonly string[];
}

export type DueArmReport = {
  /** Shards that armed for every binding. */
  shards: number;
  /** Of those, the ones with a row due now or later. */
  armed: number;
  /** Shards that did not: unreachable, on an older version, or refusing to serve (`MigrationRefused`...). */
  failed: Array<{ shard: string; error: string }>;
  /** Why the walk ended before its last shard. */
  stopped?: string;
  /** Why the shard catalog may miss shards. */
  incomplete?: string[];
  /** Bindings with parked rows in the shards that armed and those of `countParked`. */
  parked?: DueParkedCount[];
};

/** A binding's parked rows over the shards asked; `first`: some of the shards that have them. */
export type DueParkedCount = { binding: string; rows: number; shards: number; first: string[] };

export const dueArmShard = (t: AdminTarget, shard: string) => adminRequest<DueArmAnswer>(t, "POST", "/api/_ember/due/arm", { shard });

/** `old`: the version that answered is not the deployed one. `refused`: the shard serves nothing until its data or schema is fixed. */
type Outcome = { armed: number | null; parked?: Record<string, number> | undefined } | { error: string; old?: true; refused?: true };

/** One shard armed for `bindings`, or why not. */
async function armOne(t: AdminTarget, shard: string, bindings: readonly string[]): Promise<Outcome> {
  try {
    const a = await dueArmShard(t, shard);
    const missing = bindings.filter((b) => !a.bindings.includes(b));
    if (missing.length) return { error: `still on a version without ${missing.join(", ")}`, old: true };
    if (a.refused) return { error: `${a.refused.code}: ${a.refused.message.split("\n")[0]}`, refused: true };
    return { armed: a.armed, parked: a.parked };
  } catch (e) {
    // The token is wrong or the endpoint is off: no shard would answer. Never one shard's failure.
    if (e instanceof AdminApiError && (e.status === 401 || e.status === 403)) throw e;
    // A runtime without the endpoint, or a route that is not there yet.
    return { error: (e as Error).message, ...(e instanceof AdminApiError && e.status === 404 ? { old: true as const } : {}) };
  }
}

/**
 * `global:main`'s own answer, once the deployed version gives it, so no other shard is woken for nothing. The token is
 * uploaded with the version, so a refused one is waited for too.
 */
async function untilLive(o: DueArmWalk, sleep: (ms: number) => Promise<void>): Promise<Outcome> {
  for (let waited = 0, wait = 500; ; waited += wait, wait = Math.min(wait * 2, 10_000)) {
    let why: Error | null = null;
    try {
      const r = await armOne(o.target, "global:main", o.bindings);
      if (!("error" in r) || !r.old) return r;
      why = new Error(`global:main: ${r.error}`);
    } catch (e) {
      why = e as Error;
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
export function keptProgress(after: string | null, failed: Iterable<string>, cap = DUE_FAILED_KEPT): Pick<DueWalk, "after" | "failed"> {
  const left = [...failed].filter((s) => s !== "global:main" && after !== null && compareCodePoints(s, after) <= 0).sort(compareCodePoints);
  return left.length <= cap ? { after, failed: left } : { after: left[cap - 1]!, failed: left.slice(0, cap) };
}

/** Asks every shard, `rate` a second, then again those that could not answer. Throws when it cannot start or go on. */
export async function walkDueArm(o: DueArmWalk): Promise<DueArmReport> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const rate = Math.max(1, Math.floor(o.rate ?? DUE_ARM_RATE));
  const main = await untilLive(o, sleep);
  const parked = new Map<string, DueParkedCount>();
  const counted = new Set<string>();
  /** The rest of `countParked`, each shard once, then the total. */
  const withParked = async (r: DueArmReport): Promise<DueArmReport> => {
    await countParked(parked, o.target, (o.countParked ?? []).filter((s) => !counted.has(s)));
    return parked.size ? { ...r, parked: sortedParked(parked) } : r;
  };
  if ("error" in main && main.refused) return withParked({ shards: 0, armed: 0, failed: [{ shard: "global:main", error: main.error }], stopped: "global:main refuses to serve this version, so no other shard was asked" });

  const problems = o.problems ?? (async () => []);
  const [listed, incomplete] = await Promise.all([o.catalog(), problems()]);
  const all = listed.filter((s) => s !== "global:main").sort(compareCodePoints);
  const known = new Set(all);
  const out: DueArmReport = { shards: 0, armed: 0, failed: [] };
  const failed = new Map<string, { error: string; refused?: true; old?: true }>();
  const settle = (shard: string, r: Outcome) => {
    if ("error" in r) return void failed.set(shard, r);
    failed.delete(shard);
    out.shards++;
    if (r.armed !== null) out.armed++;
    counted.add(shard);
    addParked(parked, shard, r.parked);
  };
  settle("global:main", main);

  let after = o.from?.after ?? null;
  const left = after === null ? all : all.filter((s) => compareCodePoints(s, after!) > 0);
  // A shard deleted since is not asked again.
  const before = after === null ? [] : (o.from?.failed ?? []).filter((s) => known.has(s) && compareCodePoints(s, after!) <= 0);
  for (const s of before) failed.set(s, { error: "not asked again yet" });

  let saving: Promise<void> = Promise.resolve();
  let unsaved: Error | null = null;
  const save = () => {
    if (!o.save || incomplete.length) return;
    const p = keptProgress(after, failed.keys());
    saving = saving.then(() => o.save!(p)).then(() => void (unsaved = null), (e: unknown) => void (unsaved = e as Error));
  };
  const ask = async (shard: string) => settle(shard, await armOne(o.target, shard, o.bindings));
  try {
    const queue = [...left, ...before];
    if (queue.length > rate) o.log?.(`  due indexes: arming ${queue.length} shards, about ${Math.ceil(queue.length / rate)} s at ${rate}/s`);
    // `after` moves over the shards answered so far without a gap: those after one still in flight are asked again.
    const answered = new Set<number>();
    let gapless = 0;
    let n = 0;
    /** The failures that count for the stop: a shard still on the older version is waited for, so it says nothing. */
    let down = 0;
    const armedAtStart = out.shards;
    await paced(queue, rate, async (shard, i) => {
      await ask(shard);
      n++;
      const f = failed.get(shard);
      if (f && !f.old) down++;
      answered.add(i);
      while (answered.delete(gapless)) if (gapless++ < left.length) after = left[gapless - 1]!;
      if (n % (rate * REPORT_S) === 0 && n < queue.length) {
        o.log?.(`  due indexes: ${n} of ${queue.length} shards asked${failed.size ? `, ${failed.size} not armed` : ""}`);
        save();
      }
      if (down < ALL_FAILED || out.shards > armedAtStart) return true;
      out.stopped ??= `none of the first ${n} shards asked was armed`;
      return false;
    }, { sleep, now });
    if (!out.stopped) {
      // Shards created meanwhile: some may still have booted the version before.
      const later = (await o.catalog()).filter((s) => s !== "global:main" && !known.has(s));
      for (const s of later) failed.set(s, { error: "not asked yet" });
      await paced(later, rate, async (s) => (await ask(s), true), { sleep, now });
      for (const ms of RETRY_MS) {
        // A refusal is the shard's answer: asking again changes nothing until a deploy or its data does.
        const again = [...failed].flatMap(([s, f]) => (f.refused ? [] : [s]));
        if (!again.length) break;
        await sleep(ms);
        await paced(again, rate, async (s) => (await ask(s), true), { sleep, now });
      }
      if (!incomplete.length) incomplete.push(...(await problems()));
    }
  } finally {
    save();
    await saving;
    if (unsaved) o.log?.(`  warning: due indexes: the walk's progress could not be recorded (${(unsaved as Error).message})`);
  }
  if (incomplete.length) out.incomplete = incomplete;
  out.failed = [...failed].map(([shard, f]) => ({ shard, error: f.error })).sort((a, b) => compareCodePoints(a.shard, b.shard));
  return withParked(out);
}

// ------------------------------------------------------------------ deploy and `ember due arm`

export interface DueArmRun extends Pick<DueArmWalk, "target" | "rate" | "sleep" | "now" | "countParked"> {
  exec: Exec;
  project: string;
  env: string;
  /** Null: unknown, and nothing is recorded. */
  versionId: string | null;
  log(line: string): void;
}

/** The environment's shards, and why the list may miss some (the e2ee deploy guard's conditions, catalog §6.3). */
function environmentShards(o: Pick<DueArmRun, "exec" | "project" | "env" | "target" | "sleep">): Pick<DueArmWalk, "catalog" | "problems"> {
  let lossy = false;
  return {
    catalog: () => wholeCatalog({ exec: o.exec, project: o.project, env: o.env, target: o.target, onLossy: () => (lossy = true) }),
    problems: async () => {
      const found = await catalogProblems({ ...o.target, registryLosses: () => directoryLosses(o.exec, o.project, o.env), ...(o.sleep ? { sleep: o.sleep } : {}) });
      return found.length || !lossy ? found : ["the shard catalog has an unacknowledged loss"];
    },
  };
}

/** A walk for `bindings` with its progress, then its result, in the registry over what `had` says of the others. */
async function runDueArm(o: DueArmRun, bindings: readonly string[], had: Pick<DueRecord, "armed" | "walk">, from: DueWalk | null): Promise<DueArmReport> {
  const others = had.armed.filter((b) => !bindings.includes(b));
  const record = async (armed: string[], walk: DueWalk | null) => {
    if (o.versionId !== null) await writeDueRecord(o.exec, o.project, o.env, { versionId: o.versionId, armed, walk });
  };
  // `ember due arm` walks again for bindings recorded as armed: they are not until it ends.
  if (others.length !== had.armed.length) await record(others, from);
  const r = await walkDueArm({
    ...o, ...environmentShards(o), bindings, from,
    save: (p) => record(others, { bindings: [...bindings], ...p }),
  });
  if (r.incomplete) await record(others, null);
  else if (!r.failed.length && !r.stopped) await record([...others, ...bindings].sort(compareCodePoints), null);
  return r;
}

const SHOWN = 5;

function addParked(into: Map<string, DueParkedCount>, shard: string, counts: Record<string, number> | undefined): void {
  for (const [binding, rows] of Object.entries(counts ?? {})) {
    if (!rows) continue;
    const c = into.get(binding) ?? { binding, rows: 0, shards: 0, first: [] };
    into.set(binding, { binding, rows: c.rows + rows, shards: c.shards + 1, first: [...c.first, shard].sort(compareCodePoints).slice(0, SHOWN) });
  }
}
const sortedParked = (m: ReadonlyMap<string, DueParkedCount>): DueParkedCount[] => [...m.values()].sort((a, b) => compareCodePoints(a.binding, b.binding));

/** `s` as one word of a printed command, for a POSIX shell: a component's index has a `$` (`box$items.by_at`). */
export const shellWord = (s: string): string => (/^[\w@%+:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/** What a deploy says of parked rows (§6.2): a fixed handler does not give them back by itself. */
export function parkedLines(counts: readonly DueParkedCount[], env: string): string[] {
  return counts.map((c) => {
    const index = c.binding.split("#")[0]!;
    return `  due indexes: ${c.rows} parked row${c.rows === 1 ? "" : "s"} of ${index} in ${c.first.join(", ")}${c.shards > c.first.length ? ` and ${c.shards - c.first.length} more shard${c.shards - c.first.length === 1 ? "" : "s"}` : ""}: ${c.rows === 1 ? "it stays" : "they stay"} undelivered, also after this deploy. If it fixes the handler: ember due retry --env ${shellWord(env)} --shard ${shellWord(c.first[0]!)} --index ${shellWord(index)} --all`;
  });
}

/**
 * A deploy that walks no shard: the parked rows of the few shards it talks to anyway. The rest of the environment is not
 * woken to be asked. A shard that does not answer, or whose runtime has no `GET due`, is left out: this is a notice.
 */
export async function parkedIn(target: AdminTarget, shards: readonly string[]): Promise<DueParkedCount[]> {
  const parked = new Map<string, DueParkedCount>();
  await countParked(parked, target, shards);
  return sortedParked(parked);
}
async function countParked(into: Map<string, DueParkedCount>, target: AdminTarget, shards: readonly string[]): Promise<void> {
  await Promise.all(
    [...new Set(shards)].map(async (shard) => {
      const due = await dueList({ timeoutMs: PARKED_TIMEOUT_MS, ...target }, shard).catch(() => []);
      addParked(into, shard, Object.fromEntries(due.map((d) => [d.binding, d.parked])));
    }),
  );
}
const PARKED_TIMEOUT_MS = 5_000;

export function dueArmLines(r: DueArmReport, env: string): string[] {
  const n = (k: number) => `${k} shard${k === 1 ? "" : "s"}`;
  const out = [`  due indexes: ${n(r.shards)} armed for the schema's bindings (${r.armed} with rows that are or will be due)`];
  if (r.stopped) out.push(`  warning: due indexes: the arm walk stopped: ${r.stopped}. Once fixed: ember due arm --env ${env} --resume (the next deploy does it too)`);
  else if (r.failed.length) out.push(`  warning: due indexes: ${n(r.failed.length)} not armed: a row already due there waits for the shard's next wake. Retry: ember due arm --env ${env} --resume (the next deploy asks them too)`);
  for (const f of r.failed.slice(0, SHOWN)) out.push(`    ${f.shard}: ${f.error}`);
  if (r.failed.length > SHOWN) out.push(`    ... and ${r.failed.length - SHOWN} more`);
  if (r.incomplete) {
    out.push("  warning: due indexes: the shard catalog may miss shards, so the walk is not recorded and the next deploy arms every shard again:");
    for (const why of r.incomplete) out.push(`    ${why}`);
    out.push(`    after a directory loss: ember shards directory status --env ${env}, then ember shards directory ack-loss, then ember due arm --env ${env}`);
  }
  return out;
}

/** The deploy's side: what it armed, or `skipped`, why the bindings wait for each shard's next wake. */
export type DueArmOutcome = { bindings: string[] } & ({ report: DueArmReport } | { skipped: string } | { fresh: true });

/**
 * After a deploy is live: walks the shards for the bindings of `keys` that `had` does not say are armed, going on from
 * the walk it holds. Never throws: a walk that cannot run or finish is a warning with the command that arms them.
 * `skip`: why this deploy does not walk. `before`: what must not wait for the walk.
 */
export async function armDeployed(
  o: Omit<DueArmRun, "exec" | "target"> & { exec: Exec | null; target: AdminTarget | string; keys: readonly string[]; had: Pick<DueRecord, "armed" | "walk">; fresh: boolean; skip?: string; before?: () => Promise<void> },
): Promise<DueArmOutcome | null> {
  if (!o.keys.length) return null;
  if (o.fresh) return { bindings: [...o.keys], fresh: true };
  const bindings = o.keys.filter((b) => !o.had.armed.includes(b));
  if (!bindings.length) return null;
  const later = (why: string, warn: boolean): DueArmOutcome => {
    o.log(`  ${warn ? "warning: " : ""}due indexes: ${bindings.length === 1 ? "a new binding takes" : `${bindings.length} new bindings take`} effect at each shard's next wake (${why}); to arm idle shards now: ember due arm --env ${o.env}`);
    return { bindings, skipped: why };
  };
  if (!o.exec) return later("no account registry, so no list of shards", true);
  if (o.skip) return later(o.skip, false);
  if (typeof o.target === "string") return later(o.target, true);
  try {
    await o.before?.();
    const from = o.had.walk && bindings.every((b) => o.had.walk!.bindings.includes(b)) ? o.had.walk : null;
    const report = await runDueArm({ ...o, exec: o.exec, target: o.target }, bindings, o.had, from);
    for (const l of [...dueArmLines(report, o.env), ...parkedLines(report.parked ?? [], o.env)]) o.log(l);
    return { bindings, report };
  } catch (e) {
    o.log(`  warning: due indexes: the arm walk stopped (${(e as Error).message}); rows already due in idle shards wait for the shard's next wake. Continue it: ember due arm --env ${o.env} --resume`);
    return { bindings, skipped: (e as Error).message };
  }
}

export interface DueArmCommand extends Omit<DueArmRun, "versionId"> {
  resume?: boolean;
  /** The versions Cloudflare serves: a walk recorded for another one is not gone on with. */
  active: () => Promise<string[]>;
}

/** `ember due arm`: every shard, for the deployed version's bindings. Null: the deployed schema has none. */
export async function dueArmCommand(o: DueArmCommand): Promise<DueArmReport | null> {
  const [row] = await o.exec("SELECT version_id FROM environments WHERE project = ? AND env = ?", o.project, o.env);
  const versionId = typeof row?.version_id === "string" ? row.version_id : null;
  const deployed = (await dueArmShard(o.target, "global:main")).bindings;
  const r = o.resume ? await armedBefore(o) : null;
  // The record holds for the version Cloudflare serves, so `global:main` answering without one of its bindings is still
  // on the version before: what it lists would read as "nothing to resume".
  const missing = [...(r?.armed ?? []), ...(r?.walk?.bindings ?? [])].filter((b) => !deployed.includes(b));
  if (missing.length) throw new Error(`global:main still answers from the version before the last deploy (without ${missing.join(", ")}): run the command again in a minute`);
  if (!deployed.length) {
    o.log("  due indexes: the deployed schema has no .due() index");
    return null;
  }
  let had: Pick<DueRecord, "armed" | "walk"> = { armed: [], walk: null };
  let bindings = deployed;
  if (o.resume) {
    if (r) had = keptFor(r, deployed);
    bindings = deployed.filter((b) => !had.armed.includes(b));
    if (!bindings.length) {
      o.log("  due indexes: nothing to resume, every shard was armed");
      return { shards: 0, armed: 0, failed: [] };
    }
    if (!had.walk) o.log("  due indexes: no walk of the deployed version to resume: starting one");
  }
  const from = had.walk && bindings.every((b) => had.walk!.bindings.includes(b)) ? had.walk : null;
  const report = await runDueArm({ ...o, versionId }, bindings, had, from);
  for (const l of [...dueArmLines(report, o.env), ...parkedLines(report.parked ?? [], o.env)]) o.log(l);
  return report;
}

/** One shard an `ember due` command names; `known`: the shard catalog. */
export type DueOne = { target: AdminTarget; shard: string; force?: boolean; known: () => Promise<string[]> };

/** A name nobody registered would create the shard, so it is refused unless `force`. */
async function existing(o: DueOne): Promise<void> {
  if (o.force || o.shard === "global:main") return;
  const known = await o.known().catch((e: unknown) => {
    throw new Error(`the shard catalog could not be read (${(e as Error).message}), so ${o.shard} may not exist; --force asks it anyway`);
  });
  if (!known.includes(o.shard)) throw new Error(`${o.shard} is not in the shard catalog: asking for it would create it (--force does it anyway)`);
}

/** `ember due arm --shard`. */
export async function dueArmOne(o: DueOne): Promise<DueArmAnswer> {
  await existing(o);
  const a = await dueArmShard(o.target, o.shard);
  if (a.refused) throw new Error(`${o.shard}: ${a.refused.code}: ${a.refused.message}`);
  return a;
}

// ------------------------------------------------------------------ one shard's due rows (`ember due ls | parked | retry`)

/** A binding as `GET /api/_ember/due` lists it (runtime `DueListed`, redeclared). */
export type DueListed = {
  table: string; index: string; fn: string; binding: string;
  next: number | null; dueNow: number; ready: boolean;
  retrying: number; leased: number; parked: number; halted: boolean; deferredUntil: number | null;
  delivered: number; leftDue: number; threw: number; bisected: number;
};
/** `GET due/parked`'s row (server `DueParkedRow`, redeclared). */
export type DueParkedRow = { id: string; due: number | null; attempts: number; lastError: string | null; parkedAt: number | null };

/** The runtime's largest page and longest `ids` (`DUE_PARKED_PAGE`). */
const PAGE = 500;

/** One call, with what to do when the deployed runtime is older than it. */
async function dueCall<T>(t: AdminTarget, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  try {
    return (await adminRequest<{ value: T }>(t, method, `/api/_ember/${path}`, body)).value;
  } catch (e) {
    // The runtime's own 404 (an index the schema does not have) is `NotFound`; an endpoint it does not have, `not_found`.
    if (e instanceof AdminApiError && e.code === "not_found") throw new Error("the deployed runtime cannot list or retry due rows (admin level 40): update @freecorps/ember-runtime and deploy");
    throw e;
  }
}
const dueList = (t: AdminTarget, shard: string) => dueCall<DueListed[]>(t, "GET", `due?${new URLSearchParams({ shard })}`);

/** `--index table.index`; a component's table has its install's name before it (`box$items.by_at`). */
export function dueIndexArg(v: string): { table: string; index: string } {
  const at = v.lastIndexOf(".");
  if (at < 1 || at === v.length - 1) throw new Error(`--index ${v}: use table.index, as ember due ls prints it`);
  return { table: v.slice(0, at), index: v.slice(at + 1) };
}

/** `ember due ls --shard`. */
export async function dueLs(o: DueOne): Promise<DueListed[]> {
  await existing(o);
  return dueList(o.target, o.shard);
}

/** A due time as printed: an app's "never" (`Number.MAX_SAFE_INTEGER`) is past what a Date holds. */
export const dueTime = (t: number): string => (Math.abs(t) <= 8.64e15 ? new Date(t).toISOString() : `${t} (past any date)`);
export function dueLsLines(shard: string, due: readonly DueListed[]): string[] {
  if (!due.length) return [`${shard}: the deployed schema has no .due() index`];
  return due.map((d) => {
    const count = `${d.dueNow >= 10_000 ? "10000 or more" : d.dueNow} due now, ${d.retrying} retrying, ${d.leased} leased, ${d.parked} parked`;
    const notes = [
      d.halted ? `HALTED: nothing is delivered until parked rows are retried (ember due parked --shard ${shellWord(shard)} --index ${shellWord(`${d.table}.${d.index}`)})` : null,
      d.ready ? null : "its index is being built: nothing is delivered yet",
      d.deferredUntil !== null && d.deferredUntil > Date.now() ? `held until ${dueTime(d.deferredUntil)}` : null,
    ].filter((x) => x !== null);
    return `${d.table}.${d.index} -> ${d.fn}: next ${d.next === null ? "never" : dueTime(d.next)}; ${count}${notes.map((x) => `; ${x}`).join("")}`;
  });
}

export type DueParkedList = { table: string; index: string; parked: number; rows: DueParkedRow[] };

/** `ember due parked --shard`: up to `limit` parked rows of one due index, or of each that has some. */
export async function dueParked(o: DueOne & { index?: string; limit?: number }): Promise<DueParkedList[]> {
  await existing(o);
  const want = o.index === undefined ? null : dueIndexArg(o.index);
  const all = await dueList(o.target, o.shard);
  if (want && !all.some((d) => d.table === want.table && d.index === want.index)) throw new Error(`${o.index} is not a .due() index of the deployed schema${all.length ? ` (${all.map((d) => `${d.table}.${d.index}`).join(", ")})` : ""}`);
  const limit = o.limit ?? 100;
  const out: DueParkedList[] = [];
  for (const d of all) {
    if (want ? d.table !== want.table || d.index !== want.index : !d.parked) continue;
    const rows: DueParkedRow[] = [];
    let cursor: string | null = null;
    do {
      const q: Record<string, string> = { shard: o.shard, table: d.table, index: d.index, limit: String(Math.min(PAGE, limit - rows.length)), ...(cursor === null ? {} : { cursor }) };
      const page: { rows: DueParkedRow[]; cursor: string | null } = await dueCall(o.target, "GET", `due/parked?${new URLSearchParams(q)}`);
      rows.push(...page.rows);
      cursor = page.cursor;
    } while (cursor !== null && rows.length < limit);
    out.push({ table: d.table, index: d.index, parked: d.parked, rows });
  }
  return out;
}

export function dueParkedLines(shard: string, lists: readonly DueParkedList[]): string[] {
  const some = lists.filter((l) => l.rows.length);
  if (!some.length) return [`${shard}: no parked row`];
  return some.flatMap((l) => [
    `${l.table}.${l.index}: ${l.parked} parked`,
    ...l.rows.map((r) => `  ${r.id}  due ${r.due === null ? "?" : dueTime(r.due)}  ${r.attempts} attempt${r.attempts === 1 ? "" : "s"}  parked ${r.parkedAt === null ? "?" : dueTime(r.parkedAt)}  ${(r.lastError ?? "").split("\n")[0]}`),
    ...(l.parked > l.rows.length ? [`  ... and ${l.parked - l.rows.length} more (--limit)`] : []),
  ]);
}

/** `ember due retry --shard --index`: the parked rows of `ids`, or all of them. Returns how many are delivered again. */
export async function dueRetry(o: DueOne & { index: string; ids: readonly string[] | null }): Promise<number> {
  const at = dueIndexArg(o.index);
  await existing(o);
  const body = { shard: o.shard, ...at };
  const post = async (ids?: string[]) => (await dueCall<{ retried: number }>(o.target, "POST", "due/retry", { ...body, ...(ids ? { ids } : {}) })).retried;
  if (o.ids === null) return post();
  const ids = [...new Set(o.ids)];
  let n = 0;
  for (let i = 0; i < ids.length; i += PAGE) n += await post(ids.slice(i, i + PAGE));
  return n;
}

/** `ember dev`: after a build that adds a binding, every shard of the local state, as a deploy's walk. Never throws. */
export async function armLocal(target: AdminTarget, bindings: readonly string[], log: (line: string) => void): Promise<void> {
  try {
    const r = await walkDueArm({ target, bindings, catalog: () => runtimeCatalog(target), rate: 1_000 });
    const [f] = r.failed;
    if (f) log(`warning: due indexes: ${r.failed.length} local shard(s) not armed (${f.shard}: ${f.error}): a row already due there waits for the shard's next wake`);
  } catch (e) {
    log(`warning: due indexes: the local shards could not be armed (${(e as Error).message}): a row already due waits for its shard's next wake`);
  }
}
