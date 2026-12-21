// The arm walk of due indexes (#247, docs/design/due-indexes.md §6.1). A shard arms its alarm for a new `.due()` binding
// when it boots the version that has it, so one that is idle with rows already due sleeps on after a deploy. The walk
// sends every shard of the environment `POST /api/_ember/due/arm`, which boots it. `ember deploy` runs it for the
// bindings no complete walk has covered yet (the registry's `due_armed`, shared by every machine that deploys);
// `ember due arm` runs it by hand, and `--resume` continues one that stopped (its progress in `.ember/due-arm.json`).

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compareCodePoints } from "@freecorps/ember-server";
import type { Project } from "./config.ts";
import { AdminApiError, adminRequest, type AdminTarget } from "./shards.ts";

/** Shards per second (`--due-arm-rate`, `ember due arm --rate`). */
export const DUE_ARM_RATE = 50;
/** The waits before the walk asks again the shards that did not answer as they should. */
const RETRY_MS = [2_000, 5_000, 15_000];
/** How long the walk waits for the deployed version to answer (route propagation). */
const LIVE_MS = 60_000;

type Exec = (sql: string, ...params: unknown[]) => Promise<Array<Record<string, unknown>>>;

/** `POST /api/_ember/due/arm`'s answer (runtime `DueArmAnswer`, redeclared). */
export type DueArmAnswer = { shard: string; bindings: string[]; armed: number | null; refused: { code: string; message: string } | null };

/** The due bindings a schema manifest declares (`DueSpec.binding`), sorted. */
export function dueBindingKeys(schema: { tables?: Record<string, unknown> } | undefined): string[] {
  const out: string[] = [];
  for (const t of Object.values(schema?.tables ?? {})) for (const d of (t as { due?: ReadonlyArray<{ binding: string }> }).due ?? []) out.push(d.binding);
  return out.sort(compareCodePoints);
}

// ------------------------------------------------------------------ what was armed (registry)

/** The bindings every shard of the environment was armed for. */
export async function armedBindings(exec: Exec, project: string, env: string): Promise<Set<string>> {
  return new Set((await exec("SELECT binding FROM due_armed WHERE project = ? AND env = ?", project, env)).map((r) => String(r.binding)));
}

/**
 * Records a complete walk, only while the version it walked for is still the environment's: a deploy made meanwhile may
 * have dropped a binding, and recording it then would leave its rows asleep if it came back.
 */
export async function recordArmed(exec: Exec, project: string, env: string, versionId: string | null, bindings: readonly string[]): Promise<void> {
  for (const b of bindings) {
    await exec(
      "INSERT INTO due_armed (project, env, binding, at) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM environments WHERE project = ? AND env = ? AND version_id IS ?) ON CONFLICT (project, env, binding) DO UPDATE SET at = excluded.at",
      project, env, b, Date.now(), project, env, versionId,
    );
  }
}

/** Forgets the bindings not in `keep`: one that comes back later is armed again. */
export async function forgetArmed(exec: Exec, project: string, env: string, keep: readonly string[]): Promise<void> {
  await exec("DELETE FROM due_armed WHERE project = ? AND env = ? AND binding NOT IN (SELECT value FROM json_each(?))", project, env, JSON.stringify(keep));
}

// ------------------------------------------------------------------ the walk's progress (.ember/due-arm.json)

/** A walk that did not finish. `after`: every shard up to it was asked; `failed`: those of them still to ask again. */
export type DueArmProgress = { versionId: string | null; bindings: string[]; after: string | null; failed: string[] };

const progressFile = (project: Project) => join(project.stateDir, "due-arm.json");
function readProgress(project: Project): Record<string, DueArmProgress> {
  try {
    return JSON.parse(readFileSync(progressFile(project), "utf8")) as Record<string, DueArmProgress>;
  } catch {
    return {};
  }
}
export const loadDueArmProgress = (project: Project, env: string): DueArmProgress | null => readProgress(project)[env] ?? null;
export function saveDueArmProgress(project: Project, env: string, p: DueArmProgress | null): void {
  const all = readProgress(project);
  if (p) all[env] = p;
  else if (env in all) delete all[env];
  else return;
  mkdirSync(project.stateDir, { recursive: true });
  writeFileSync(progressFile(project), JSON.stringify(all, null, 2) + "\n");
}

// ------------------------------------------------------------------ the walk

export interface DueArmWalk {
  target: AdminTarget;
  /** The bindings each shard must answer it arms for: one that runs an older version is asked again. */
  bindings: readonly string[];
  /** Every shard of the environment (`wholeCatalog`). */
  catalog(): Promise<string[]>;
  /** Where a walk that stopped goes on from. */
  from?: Pick<DueArmProgress, "after" | "failed">;
  rate?: number;
  /** After each second's shards: the progress to keep. */
  progress?(p: Pick<DueArmProgress, "after" | "failed">): void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
}

export type DueArmReport = {
  /** Shards that armed for every binding. */
  shards: number;
  /** Of those, the ones with a row due now or later. */
  armed: number;
  /** Shards that did not: unreachable, on an older version, or refusing to serve (`MigrationRefused`...). */
  failed: Array<{ shard: string; error: string }>;
};

export const dueArmShard = (t: AdminTarget, shard: string) => adminRequest<DueArmAnswer>(t, "POST", "/api/_ember/due/arm", { shard });

/** One shard armed for `bindings`, or why not (`old`: the version that answered is not the deployed one). */
async function armOne(t: AdminTarget, shard: string, bindings: readonly string[]): Promise<{ armed: number | null } | { error: string; old?: true }> {
  try {
    const a = await dueArmShard(t, shard);
    if (a.refused) return { error: `${a.refused.code}: ${a.refused.message.split("\n")[0]}` };
    const missing = bindings.filter((b) => !a.bindings.includes(b));
    if (missing.length) return { error: `still on a version without ${missing.join(", ")}`, old: true };
    return { armed: a.armed };
  } catch (e) {
    // The token is wrong or the endpoint is off: no shard would answer. Never one shard's failure.
    if (e instanceof AdminApiError && (e.status === 401 || e.status === 403)) throw e;
    // A runtime without the endpoint, or a route that is not there yet.
    return { error: (e as Error).message, ...(e instanceof AdminApiError && e.status === 404 ? { old: true as const } : {}) };
  }
}

/**
 * Waits until the deployed version answers on `global:main`, so no other shard is woken for nothing. The token is
 * uploaded with the version, so a refused one is waited for too. Any other failure of that shard is the walk's to report.
 */
async function untilLive(o: DueArmWalk, sleep: (ms: number) => Promise<void>): Promise<void> {
  for (let waited = 0, wait = 500; ; waited += wait, wait = Math.min(wait * 2, 10_000)) {
    let why: Error | null = null;
    try {
      const r = await armOne(o.target, "global:main", o.bindings);
      if (!("error" in r) || !r.old) return;
      why = new Error(`global:main: ${r.error}`);
    } catch (e) {
      why = e as Error;
    }
    if (waited >= LIVE_MS) throw why;
    await sleep(wait);
  }
}

/** Asks every shard, `rate` a second, then again those that failed. Throws when the catalog or the version cannot be read. */
export async function walkDueArm(o: DueArmWalk): Promise<DueArmReport> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const rate = Math.max(1, Math.floor(o.rate ?? DUE_ARM_RATE));
  await untilLive(o, sleep);
  const all = (await o.catalog()).slice().sort(compareCodePoints);
  const out: DueArmReport = { shards: 0, armed: 0, failed: [] };
  let after = o.from?.after ?? null;
  const pass = async (shards: readonly string[], done: (chunk: readonly string[], failed: DueArmReport["failed"]) => void) => {
    for (let i = 0; i < shards.length; i += rate) {
      const chunk = shards.slice(i, i + rate);
      const t0 = now();
      const failed: DueArmReport["failed"] = [];
      await Promise.all(
        chunk.map(async (shard) => {
          const r = await armOne(o.target, shard, o.bindings);
          if ("error" in r) return void failed.push({ shard, error: r.error });
          out.shards++;
          if (r.armed !== null) out.armed++;
        }),
      );
      done(chunk, failed);
      if (i + rate < shards.length) await sleep(Math.max(0, 1_000 - (now() - t0)));
    }
  };
  const listed = new Set(all);
  // A shard deleted since is not asked again.
  let failed: DueArmReport["failed"] = (o.from?.failed ?? []).filter((s) => listed.has(s)).map((shard) => ({ shard, error: "not asked again yet" }));
  const save = () => o.progress?.({ after, failed: failed.map((f) => f.shard) });
  const left = after === null ? all : all.filter((s) => compareCodePoints(s, after!) > 0);
  if (left.length > rate) o.log?.(`  due indexes: arming ${left.length} shards, about ${Math.ceil(left.length / rate)} s at ${rate}/s`);
  await pass(left, (chunk, bad) => {
    after = chunk[chunk.length - 1]!;
    failed.push(...bad);
    save();
  });
  // The shards a walk that stopped had left are asked at once; those of this pass, after a wait.
  const waits = o.from?.failed.length ? [0, ...RETRY_MS] : RETRY_MS;
  for (const ms of waits) {
    if (!failed.length) break;
    if (ms) await sleep(ms);
    const again = failed.map((f) => f.shard);
    const still = new Map(failed.map((f) => [f.shard, f]));
    await pass(again, (chunk, bad) => {
      for (const s of chunk) still.delete(s);
      for (const f of bad) still.set(f.shard, f);
      failed = [...still.values()];
      save();
    });
  }
  out.failed = failed.sort((a, b) => compareCodePoints(a.shard, b.shard));
  return out;
}

// ------------------------------------------------------------------ deploy and `ember due arm`

export interface DueArmRun extends Omit<DueArmWalk, "progress" | "from"> {
  exec: Exec;
  project: Project;
  env: string;
  versionId: string | null;
  log(line: string): void;
}

/**
 * A walk for `bindings` with its progress kept and, once every shard is armed, their record in the registry. `resume`:
 * from the progress of the same deployed version, for its bindings (none: `ember due arm` starts a new one).
 */
export async function runDueArm(o: DueArmRun, from?: DueArmProgress): Promise<DueArmReport> {
  const bindings = [...o.bindings];
  const save = (p: Pick<DueArmProgress, "after" | "failed">) => saveDueArmProgress(o.project, o.env, { versionId: o.versionId, bindings, ...p });
  if (!from) save({ after: null, failed: [] });
  const r = await walkDueArm({ ...o, ...(from ? { from } : {}), progress: save });
  if (!r.failed.length) {
    await recordArmed(o.exec, o.project.config.project, o.env, o.versionId, bindings);
    saveDueArmProgress(o.project, o.env, null);
  }
  return r;
}

const SHOWN = 5;
export function dueArmLines(r: DueArmReport, env: string): string[] {
  const n = (k: number) => `${k} shard${k === 1 ? "" : "s"}`;
  const out = [`  due indexes: ${n(r.shards)} armed for the schema's bindings (${r.armed} with rows that are or will be due)`];
  if (r.failed.length) {
    out.push(`  warning: due indexes: ${n(r.failed.length)} not armed: a row already due there waits for the shard's next wake. Retry: ember due arm --env ${env} --resume`);
    for (const f of r.failed.slice(0, SHOWN)) out.push(`    ${f.shard}: ${f.error}`);
    if (r.failed.length > SHOWN) out.push(`    ... and ${r.failed.length - SHOWN} more`);
  }
  return out;
}

/** The deploy's side: what it armed, or `skipped`, why the bindings wait for each shard's next wake. */
export type DueArmOutcome = { bindings: string[] } & ({ report: DueArmReport } | { skipped: string } | { fresh: true });

/**
 * After a deploy is live: walks the shards for the bindings of `keys` that no complete walk covered yet. Never throws: a
 * walk that cannot run or finish is a warning with the command that arms them. `skip`: why this deploy does not walk.
 */
export async function armDeployed(o: Omit<DueArmRun, "bindings" | "exec" | "target"> & { keys: readonly string[]; exec: Exec | null; target: AdminTarget | string; fresh: boolean; skip?: string }): Promise<DueArmOutcome | null> {
  const project = o.project.config.project;
  try {
    // Again, now that this version is the recorded one: a walk of the previous version may have ended since the first.
    if (o.exec) await forgetArmed(o.exec, project, o.env, o.keys);
  } catch (e) {
    o.log(`  warning: due indexes: the registry could not be updated (${(e as Error).message}); if a removed .due() index comes back, run ember due arm --env ${o.env} after that deploy`);
  }
  if (!o.keys.length) return null;
  let bindings = [...o.keys];
  const later = (why: string, warn: boolean): DueArmOutcome => {
    o.log(`  ${warn ? "warning: " : ""}due indexes: ${bindings.length === 1 ? "a new binding takes" : `${bindings.length} new bindings take`} effect at each shard's next wake (${why}); to arm idle shards now: ember due arm --env ${o.env}`);
    return { bindings, skipped: why };
  };
  try {
    if (!o.exec) return later("no account registry, so no list of shards", true);
    // A Worker that did not exist has no shard: nothing is asleep, and every one to come boots with the bindings.
    if (o.fresh) {
      await recordArmed(o.exec, project, o.env, o.versionId, bindings);
      return { bindings, fresh: true };
    }
    const armed = await armedBindings(o.exec, project, o.env);
    bindings = bindings.filter((b) => !armed.has(b));
    if (!bindings.length) return null;
    if (o.skip) return later(o.skip, false);
    if (typeof o.target === "string") return later(o.target, true);
    const report = await runDueArm({ ...o, exec: o.exec, target: o.target, bindings });
    for (const l of dueArmLines(report, o.env)) o.log(l);
    return { bindings, report };
  } catch (e) {
    o.log(`  warning: due indexes: the arm walk stopped (${(e as Error).message}); rows already due in idle shards wait for the shard's next wake. Continue it: ember due arm --env ${o.env} --resume`);
    return { bindings, skipped: (e as Error).message };
  }
}

export interface DueArmCommand extends Omit<DueArmRun, "bindings" | "versionId"> {
  resume?: boolean;
}

/** `ember due arm`: every shard, for the deployed version's bindings. Null: the deployed schema has none. */
export async function dueArmCommand(o: DueArmCommand): Promise<DueArmReport | null> {
  const project = o.project.config.project;
  const [row] = await o.exec("SELECT version_id FROM environments WHERE project = ? AND env = ?", project, o.env);
  const versionId = (row?.version_id as string | null | undefined) ?? null;
  const from = o.resume ? loadDueArmProgress(o.project, o.env) : null;
  let bindings = from?.bindings ?? [];
  if (!from || from.versionId !== versionId) {
    bindings = (await dueArmShard(o.target, "global:main")).bindings;
    if (!bindings.length) {
      o.log("  due indexes: the deployed schema has no .due() index");
      return null;
    }
    if (o.resume) {
      const armed = await armedBindings(o.exec, project, o.env);
      if (bindings.every((b) => armed.has(b))) {
        o.log("  due indexes: nothing to resume, every shard was armed");
        return { shards: 0, armed: 0, failed: [] };
      }
      o.log("  due indexes: no walk of the deployed version to resume here (.ember/due-arm.json): starting one");
    }
  }
  const report = await runDueArm({ ...o, bindings, versionId }, from && from.versionId === versionId ? from : undefined);
  for (const l of dueArmLines(report, o.env)) o.log(l);
  return report;
}
