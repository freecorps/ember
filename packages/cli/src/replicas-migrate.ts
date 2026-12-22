// `ember replicas migrate --env <e> --yes [--resume | --abort]` (#220 slice 3, docs/design/replicated-snapshots.md
// §11.3, D-56, D-73): moves an existing environment's `.replicated()` tables from push to the pull layout in one
// explicit step with a short planned pause of replicated writes. No live mirror, no dual write, no lease, no fence
// (D-53): the registry's plain lock (`dir_op`, operation `replicas-migrate`) serializes the run, every step is recorded
// in `environments.rep_migrate` (times stamped by D1), and a re-run resumes from the first step not recorded.
//
// Steps: preconditions → lock → PITR bookmark of `global:main` → the pause (`rep_paused`) → the deploy with the bucket
// and `EMBER_REPLICAS_LAYOUT=migrating` (the publisher beside push, its heads unmarked) → verify (`{ rows, DocSetHash }`
// per group, source against R2) → resume (the registry's `rep_layout` = `pull` first, so `ember deploy`'s floor holds
// whatever happens to this run's answer; then the runtime commits `pub_layout`, waits for a marked head, clears the
// pause) → record and release. `--abort`, before the resume only, deploys the version
// that ran before the migration again and clears the pause, also resumably.

import { D1_NOW_MS, DirectoryLock, DirectoryLockError, lockedMessage, readDirectoryEnv, type RegistryExec } from "./directory-registry.ts";
import { adminRequest, AdminApiError, type AdminTarget } from "./shards.ts";

type Lineage = [number, string];
type Pause = { at: number; refused: number };
type Group = { g: string; source: { rows: number; hash: string }; r2: { rows: number; hash: string } | null; match: boolean };

/** `environments.rep_migrate`: the migration's progress. `*At` times are D1-stamped ms; `pause` is the runtime's own. */
export interface ReplicasMigrateRecord {
  /** The `dir_op` value of the run holding the lock: a re-run finding it still held resumes as that holder. */
  holder?: string;
  step: "locked" | "bookmarked" | "paused" | "deployed" | "verified" | "resumed" | "done" | "aborting" | "aborted";
  bookmark?: string;
  bookmarkAt?: number;
  /** The version deployed before the run (`--abort` deploys it again) and its bundle (step 4 rebuilds it). */
  previousVersion?: string;
  bundleHash?: string;
  pausedAt?: number;
  /** The runtime's pause (`rep_paused`: when `global:main` set it, the replicated commits it refused so far). */
  pause?: Pause;
  lineage?: Lineage;
  verified?: { seq: number; groups: Array<{ g: string; rows: number; hash: string }> };
  resumedAt?: number;
  /** The measured pause (the runtime's resume time minus its pause time) and the refused replicated commit attempts. */
  pauseMs?: number;
  refused?: number;
  /** `--abort`'s progress: 1 = the previous version deployed, 2 = the pause cleared. */
  abortStep?: number;
  abortFrom?: ReplicasMigrateRecord["step"];
}

export interface ReplicasMigrateDeps {
  exec: RegistryExec;
  project: string;
  env: string;
  admin: AdminTarget;
  /** The version serving 100% of traffic (null: a gradual split, or none) and the latest uploaded one. */
  versions(): Promise<{ deployed: string | null; latest: string | null }>;
  /** The bundle built here has the pull layout (`runtimeReplicasLayout`). */
  bundleSupports(): boolean;
  /** The bucket, created when missing (`ensureReplicasBucket`): `unavailable` when R2 is not available to the token. */
  bucket(): Promise<"exists" | "created" | { unavailable: string }>;
  /** Throws when the project's own files would make step 4's deploy refuse; asked before the lock, while it is ahead. */
  deployable(): Promise<void>;
  /** Step 4: an `ember deploy` under this lock, of the deployed version's bundle, with the layout `migrating`. */
  deploy(o: { holder: string; bundleHash: string }): Promise<void>;
  /** `--abort`: `versionId` deployed to 100% (it binds no bucket: push). */
  deployVersion(versionId: string): Promise<void>;
  /** Between verify attempts while the first snapshot is still being written (tests pass a no-op). */
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

export interface ReplicasMigrateOptions {
  yes?: boolean;
  /** Resume a recorded run (the default when one is recorded; accepted for the documented command line). */
  resume?: boolean;
  abort?: boolean;
  unlock?: boolean;
  dryRun?: boolean;
}

export class ReplicasMigrateError extends Error {
  override name = "ReplicasMigrateError";
}

/** Within a day of PITR's 30 days a resumed run refuses to go on before the resume (the bookmark would expire). */
const BOOKMARK_MAX_AGE_MS = 29 * 86_400_000;
/** Verify attempts while the publisher writes the first snapshot (each runs one publish turn). */
const VERIFY_ATTEMPTS = 20;
/** Resume answering `not_published` (the marked head not in R2 yet) is asked again this many times, 2 s apart. */
const RESUME_ATTEMPTS = 15;
const RESUME_RETRY_MS = 2_000;
const OPERATION = "replicas-migrate";
const PATH = "/api/_ember/replicas/migration";

type Status = { layout: "push" | "migrating" | "pull"; bound: boolean; paused: Pause | null; lineage: Lineage | null; seq: number; targets: number; groups: Array<{ g: string; rows: number; bytes: number }>; maxRows: number; maxBytes: number };
type Verify = { ready: false; reason: string; lineage: Lineage | null } | { ready: true; lineage: Lineage; seq: number; match: boolean; groups: Group[] };

export async function readReplicasMigrateRecord(exec: RegistryExec, project: string, env: string): Promise<ReplicasMigrateRecord | null> {
  const [r] = await exec("SELECT rep_migrate FROM environments WHERE project = ? AND env = ?", project, env);
  return typeof r?.rep_migrate === "string" ? (JSON.parse(r.rep_migrate) as ReplicasMigrateRecord) : null;
}

/** What `migrate` prints before it asks for `--yes` (§11.3). */
export function replicasMigrateConsequences(env: string): string[] {
  return [
    `ember replicas migrate --env ${env}: moves this environment's .replicated() tables to the pull layout. It will:`,
    "  - take a PITR bookmark of global:main;",
    "  - pause replicated writes for the length of this step (≈ 15–35 s): a commit that writes a .replicated() table fails",
    "    with Unavailable (reason maintenance, retryAfterMs); other writes and every read go on;",
    `  - create the R2 bucket ember-<project>-${env}-replicas and deploy once to 100% (every Durable Object resets);`,
    "  - verify every group (rows and DocSetHash, global:main against R2), then commit the layout and resume writes;",
    "  - change freshness: target shards see a replicated write within 33 s (push: seconds), and a write costs one",
    "    publish whatever the number of target shards;",
    "  - there is NO way back to push after the resume (--abort works only before it).",
  ];
}

export async function replicasMigrateCommand(deps: ReplicasMigrateDeps, o: ReplicasMigrateOptions): Promise<ReplicasMigrateRecord | null> {
  const { exec, project, env, log } = deps;
  const where = `${project}/${env}`;
  if (o.unlock) return unlock(deps, o);
  if (o.dryRun) return dryRun(deps);
  const d = await readDirectoryEnv(exec, project, env);
  if (!d) throw new ReplicasMigrateError(`the registry has no environment ${where}: deploy it first`);
  let rec = await readReplicasMigrateRecord(exec, project, env);
  if (o.abort) return abort(deps, o, rec);
  if (rec?.step === "aborting") throw new ReplicasMigrateError(`${where}: an abort is in progress: finish it with \`ember replicas migrate --env ${env} --abort --yes\`, then migrate again`);
  const [layout] = await exec("SELECT rep_layout FROM environments WHERE project = ? AND env = ?", project, env);
  // `rep_layout` is written before the resume (review A-M2): with a run on record, only its step says it finished.
  if (rec?.step === "done" || (layout?.rep_layout === "pull" && (!rec || rec.step === "aborted"))) {
    log(`${where} already runs .replicated() tables in the pull layout${rec?.resumedAt !== undefined ? ` (resumed at ${iso(rec.resumedAt)})` : ""}: nothing to do`);
    return rec;
  }
  const resuming = rec !== null && rec.step !== "aborted";
  if (!o.yes) {
    for (const l of replicasMigrateConsequences(env)) log(l);
    throw new ReplicasMigrateError(`re-run with --yes to migrate ${where}${resuming ? " (it resumes from its recorded step)" : ""}`);
  }
  // Past step 4 nothing is deployed any more, and replicated writes stay paused until the run ends: not a reason to stop.
  if (!rec || !["deployed", "verified", "resumed"].includes(rec.step)) await deps.deployable();
  const lock = await takeLock(deps, rec);
  try {
    const save = (patch: Partial<ReplicasMigrateRecord>, stamp?: "bookmarkAt" | "pausedAt" | "resumedAt") => saveRecord(deps, lock, (rec = { ...rec!, ...patch }), stamp).then((r) => (rec = r));
    if (!rec || rec.step === "aborted") rec = { step: "locked" };
    await save({ holder: lock.holder });
    // Preconditions once the lock is held, until the pause changed something; a later step re-checks what it needs.
    if (rec.step === "locked" || rec.step === "bookmarked") await preconditions(deps);
    if (rec.step === "locked") {
      const { deployed } = await deps.versions();
      const [row] = deployed ? await exec("SELECT bundle_hash FROM deployments WHERE project = ? AND env = ? AND version_id = ? AND bundle_hash IS NOT NULL ORDER BY id DESC LIMIT 1", project, env, deployed) : [];
      if (typeof row?.bundle_hash !== "string") throw new ReplicasMigrateError(`${where}: the registry recorded no bundle hash for the deployed version ${String(deployed)} (an upload by an older CLI or another tool): run \`ember deploy\` once with this CLI, then re-run migrate`);
      const mark = await adminRequest<{ bookmark?: { bookmark?: string } }>(deps.admin, "POST", "/api/_ember/bookmark", { shard: "global:main", label: "replicas-migrate" });
      const bookmark = mark.bookmark?.bookmark;
      if (!bookmark) throw new ReplicasMigrateError(`${where}: global:main's PITR bookmark could not be taken; nothing changed`);
      await save({ step: "bookmarked", bookmark, previousVersion: deployed!, bundleHash: row.bundle_hash }, "bookmarkAt");
      log(`  bookmark of global:main: ${bookmark}`);
    } else if (rec.bookmarkAt !== undefined && rec.step !== "resumed") {
      const [now] = await exec(`SELECT ${D1_NOW_MS} AS now`);
      if (Number(now?.now) - rec.bookmarkAt > BOOKMARK_MAX_AGE_MS) throw new ReplicasMigrateError(`${where}: the bookmark taken at ${iso(rec.bookmarkAt)} is within a day of PITR's 30 days: run migrate --abort --yes, then migrate again`);
    }
    if (rec.step === "bookmarked") {
      const r = await adminRequest<{ paused: Pause }>(deps.admin, "POST", PATH, { pause: true });
      await save({ step: "paused", pause: r.paused }, "pausedAt");
      log("  replicated writes paused (Unavailable, maintenance); other writes and reads go on");
    }
    if (rec.step === "paused") {
      const { deployed, latest } = await deps.versions();
      if (!deployed || deployed !== latest) throw new ReplicasMigrateError(`${where}: the latest uploaded version is not the one deployed to 100% (a gradual split or a newer upload): the pause stays; deploy that version again or --abort, then re-run`);
      log("  deploying with the bucket bound (EMBER_REPLICAS_LAYOUT=migrating)");
      await deps.deploy({ holder: lock.holder, bundleHash: rec.bundleHash! });
      await save({ step: "deployed" });
    }
    // Verify, then resume with the verified lineage; a lineage that changed in between (global:main started another)
    // is verified again, a bounded number of times.
    for (let round = 0; rec.step === "deployed" || rec.step === "verified"; round++) {
      if (round >= 3) throw new ReplicasMigrateError(`${where}: global:main's lineage keeps changing between verify and resume: the pause stays; re-run (it verifies again), or --abort --yes if the layout is not committed yet`);
      if (rec.step === "deployed") {
        let v: Verify | null = null;
        for (let k = 0; k < VERIFY_ATTEMPTS && !v?.ready; k++) {
          if (k > 0) await deps.sleep(1_000);
          v = await adminRequest<Verify & { ok: true }>(deps.admin, "POST", `${PATH}/verify`, {});
        }
        if (!v?.ready) throw new ReplicasMigrateError(`${where}: global:main has not published every group yet (${v?.reason ?? "no answer"}): the pause stays; re-run to verify again, or --abort --yes`);
        for (const g of v.groups) log(`  ${g.g}: ${g.source.rows} row(s), DocSetHash ${g.source.hash}; R2 ${g.r2 ? `${g.r2.rows} row(s), ${g.r2.hash}` : "missing"}${g.match ? "" : "  MISMATCH"}`);
        if (!v.match) throw new ReplicasMigrateError(`${where}: the published lineage ${JSON.stringify(v.lineage)} does not match global:main's tables (above): the pause stays; re-run to verify again, or --abort --yes`);
        await save({ step: "verified", lineage: v.lineage, verified: { seq: v.seq, groups: v.groups.map((g) => ({ g: g.g, rows: g.source.rows, hash: g.source.hash })) } });
      }
      if (rec.step === "verified") {
        // The pause as the runtime holds it right before the resume clears it (a resume whose answer was lost loses it).
        const s = await adminRequest<Status>(deps.admin, "GET", PATH);
        if (s.paused) await save({ pause: s.paused });
        // The floor's input before the irreversible commit (review A-M2): a resume whose answer is lost, a run that
        // dies after it, or a registry write that fails after it would otherwise leave global:main committed while the
        // registry says push, and an `ember deploy` after `--unlock` would send push. `--abort`, the one path that can
        // still find the runtime uncommitted, reads the status first and clears this before it deploys.
        const [held] = await exec("UPDATE environments SET rep_layout = 'pull' WHERE project = ? AND env = ? AND dir_op = ? RETURNING 1 AS ok", project, env, lock.holder);
        if (!held) throw new ReplicasMigrateError("the registry lock was broken meanwhile (--unlock): this run stops before the resume; re-run migrate to resume");
        let r: { paused: Pause | null; resumedAt: number; lineage: Lineage };
        try {
          // `not_published`: committed, and the marked head is not in R2 yet (a turn that deferred a group, an R2 error;
          // the publisher keeps publishing on its own): asked again, a bounded number of times, so the pause does not
          // wait on the operator. Each call commits nothing new and runs at most two turns.
          for (let k = 0; ; k++) {
            try {
              r = await adminRequest<typeof r>(deps.admin, "POST", PATH, { resume: true, lineage: rec.lineage });
              break;
            } catch (e) {
              if (!(e instanceof AdminApiError && e.code === "not_published") || k + 1 >= RESUME_ATTEMPTS) throw e;
              log(`  ${e.message} (attempt ${k + 1} of ${RESUME_ATTEMPTS})`);
              await deps.sleep(RESUME_RETRY_MS);
            }
          }
        } catch (e) {
          if (e instanceof AdminApiError && e.code === "not_paused") {
            // The pause is gone (a restore of global:main to before it): writes since are in no verify. Pause again
            // (the deploy with `migrating` is still in place), then verify again. The step goes back first: a run that
            // dies after the new pause, before saving, verifies again rather than resume on the old verify (Gitar on
            // #370; the runtime refuses that resume `not_verified` too, the fresh pause dropped its record).
            log(`  ${e.message}: pausing again`);
            await save({ step: "deployed" });
            const p = await adminRequest<{ paused: Pause }>(deps.admin, "POST", PATH, { pause: true });
            await save({ pause: p.paused }, "pausedAt");
            continue;
          }
          // `not_verified`: global:main holds no verify of this lineage in this pause (a restore took it, a pause again
          // dropped it); `lineage_changed`: global:main started another lineage. Either way: verify again.
          if (!(e instanceof AdminApiError && (e.code === "lineage_changed" || e.code === "not_verified"))) throw e;
          log(`  ${e.message}: verifying again`);
          await save({ step: "deployed" });
          continue;
        }
        const pause = r.paused ?? rec.pause;
        await save({ step: "resumed", ...(pause ? { pause, pauseMs: Math.max(0, r.resumedAt - pause.at), refused: pause.refused } : {}) }, "resumedAt");
      }
    }
    if (rec.step === "resumed") {
      rec = await save({ step: "done" });
      await lock.release();
      log(`${where} runs .replicated() tables in the pull layout (lineage ${JSON.stringify(rec.lineage)}).`);
      log(`  replicated-write pause ${rec.pauseMs !== undefined ? `${(rec.pauseMs / 1000).toFixed(1)} s` : "not measured (the resume's answer was lost)"} (recorded ${iso(rec.pausedAt)} → ${iso(rec.resumedAt)}), ${rec.refused ?? 0} replicated commit attempt(s) refused`);
      log(`  verified ${rec.verified?.groups.map((g) => `${g.g} ${g.rows} row(s) ${g.hash}`).join("; ") ?? "-"}; bookmark ${rec.bookmark ?? "-"}`);
      log("  target shards switch to the lineage at their next check (≤ 33 s); global:main deletes push's rows in pages; the next `ember deploy` sends EMBER_REPLICAS_LAYOUT=pull");
      return rec;
    }
    throw new ReplicasMigrateError(`${where}: the migration record is at step ${rec.step}, which migrate cannot continue`);
  } catch (e) {
    if (rec?.step === "locked") {
      // Nothing changed yet (preconditions, or the bookmark): the lock is freed. Past the bookmark the pause may have
      // been set (its answer lost), so the lock stays held and nothing deploys meanwhile.
      await lock.release();
      throw e;
    }
    log(`  the migration stopped; its lock stays held so nothing deploys meanwhile. Re-run \`ember replicas migrate --env ${env} --yes\` to resume, or --abort --yes before the resume.`);
    throw e;
  }
}

const iso = (ms: number | undefined) => (ms === undefined ? "-" : new Date(ms).toISOString());

async function takeLock(deps: ReplicasMigrateDeps, rec: ReplicasMigrateRecord | null): Promise<DirectoryLock> {
  const { exec, project, env } = deps;
  if (rec?.holder && rec.step !== "aborted" && rec.step !== "done") {
    const held = await DirectoryLock.resume(exec, project, env, rec.holder);
    if (held) return held;
  }
  const d = await readDirectoryEnv(exec, project, env);
  if (d?.op) throw new DirectoryLockError(lockedMessage(project, env, d));
  return DirectoryLock.acquire(exec, project, env, OPERATION);
}

async function saveRecord(deps: Pick<ReplicasMigrateDeps, "exec" | "project" | "env">, lock: DirectoryLock, rec: ReplicasMigrateRecord, stamp?: "bookmarkAt" | "pausedAt" | "resumedAt"): Promise<ReplicasMigrateRecord> {
  const value = stamp && rec[stamp] === undefined ? `json_set(?, '$.${stamp}', ${D1_NOW_MS})` : "?";
  const [r] = await deps.exec(`UPDATE environments SET rep_migrate = ${value} WHERE project = ? AND env = ? AND dir_op = ? RETURNING rep_migrate`, JSON.stringify(rec), deps.project, deps.env, lock.holder);
  if (!r) throw new ReplicasMigrateError("the registry lock was broken meanwhile (--unlock): this run stops; re-run migrate to resume");
  return JSON.parse(String(r.rep_migrate)) as ReplicasMigrateRecord;
}

async function preconditions(deps: ReplicasMigrateDeps): Promise<void> {
  const fails = await preconditionFailures(deps);
  if (fails.length) throw new ReplicasMigrateError(`${deps.project}/${deps.env} cannot migrate:\n${fails.map((f) => `  - ${f}`).join("\n")}`);
}

/** §11.3 step 1's preconditions; each failure is a line (empty: all hold). */
export async function preconditionFailures(deps: ReplicasMigrateDeps): Promise<string[]> {
  const fails: string[] = [];
  const { deployed, latest } = await deps.versions();
  if (!deployed) fails.push("no single version serves 100% of traffic (a gradual split is active, or nothing is deployed)");
  else if (deployed !== latest) fails.push("the latest uploaded version is not the deployed one: run `ember deploy` first (after an --abort, the migration's own upload is still the latest)");
  if (!deps.bundleSupports()) fails.push("the bundle built here has no pull layout (its @freecorps/ember-runtime declares no replicasLayout): upgrade it");
  try {
    const caps = await adminRequest<{ features?: string[] }>(deps.admin, "GET", "/api/_ember/capabilities");
    if (!caps.features?.includes("replicas/migration")) fails.push("the deployed runtime has no pull support (its capabilities do not list replicas/migration): deploy a newer @freecorps/ember-runtime first");
    else {
      const s = await adminRequest<Status>(deps.admin, "GET", PATH);
      if (s.layout === "pull") fails.push("global:main already runs the pull layout");
      for (const g of s.groups) if (g.rows > s.maxRows || g.bytes > s.maxBytes) fails.push(`group ${g.g} holds ${g.rows} row(s) and ${g.bytes} bytes, above the cap (${s.maxRows} rows, ${s.maxBytes} bytes): the pull layout would refuse its writes`);
    }
  } catch (e) {
    if (e instanceof AdminApiError && e.code === "no_replicated_tables") fails.push("the deployed schema has no .replicated() tables: nothing to migrate");
    else fails.push(`global:main could not be read (${(e as Error).message})`);
  }
  const b = await deps.bucket();
  if (typeof b === "object") fails.push(`R2 is not available to the token (the bucket could not be created: ${b.unavailable})`);
  return fails;
}

/** `--abort`, before the resume only, each step recorded so a crashed abort resumes. */
async function abort(deps: ReplicasMigrateDeps, o: ReplicasMigrateOptions, rec: ReplicasMigrateRecord | null): Promise<ReplicasMigrateRecord | null> {
  const { exec, project, env, log } = deps;
  const where = `${project}/${env}`;
  if (!rec) {
    log(`${where}: no migration to abort`);
    return rec;
  }
  if (rec.step === "aborted") {
    // A point-in-time restore of global:main into the migration's window brings its pause back after the abort; the
    // runtime cannot tell it from step 3's, so the operator's --abort clears it again (idempotent, D-73).
    const s = await adminRequest<Status>(deps.admin, "GET", PATH);
    if (!s.paused || s.layout === "pull") {
      log(`${where}: no migration to abort`);
      return rec;
    }
    if (!o.yes) throw new ReplicasMigrateError(`${where}: the migration was aborted, but replicated writes are paused again (a restore of global:main into its window?): pass --yes to clear the pause`);
    await adminRequest(deps.admin, "POST", PATH, { abort: true });
    log(`${where}: the pause a restore brought back is cleared; replicated writes resume`);
    return rec;
  }
  const committed = `${where}: the layout is committed (the migration resumed): there is no way back to push`;
  if (rec.step === "resumed" || rec.step === "done") throw new ReplicasMigrateError(committed);
  // A resume whose answer was lost may have committed: nothing is deployed before the runtime says it did not.
  const s = await adminRequest<Status>(deps.admin, "GET", PATH);
  if (s.layout === "pull") throw new ReplicasMigrateError(`${committed}; run \`ember replicas migrate --env ${env} --yes\` to record it`);
  if (!o.yes) throw new ReplicasMigrateError(`--abort deploys the version deployed before the migration (${rec.previousVersion ?? "none yet"}) to 100% and clears the pause on ${where}: pass --yes`);
  const lock = await takeLock(deps, rec);
  const save = (patch: Partial<ReplicasMigrateRecord>) => saveRecord(deps, lock, (rec = { ...rec!, ...patch }));
  const from = rec.step === "aborting" ? rec.abortFrom : rec.step;
  try {
    await save({ step: "aborting", holder: lock.holder, ...(from ? { abortFrom: from } : {}) });
    if ((rec.abortStep ?? 0) < 1) {
      // The runtime is not committed (read above): the `pull` a resume attempt recorded first is taken back before
      // anything deploys, so the redeploy and every later `ember deploy` send push (review A-M2).
      const [held] = await exec("UPDATE environments SET rep_layout = NULL WHERE project = ? AND env = ? AND dir_op = ? RETURNING 1 AS ok", project, env, lock.holder);
      if (!held) throw new ReplicasMigrateError("the registry lock was broken meanwhile (--unlock): the abort stops; re-run it");
      // Only once step 4 may have run is there a deploy to undo.
      if (from === "paused" || from === "deployed" || from === "verified") {
        if (!rec.previousVersion) throw new ReplicasMigrateError(`${where}: the version deployed before the migration is unknown; deploy it by hand, then --abort again`);
        await deps.deployVersion(rec.previousVersion);
        log(`  deployed ${rec.previousVersion} again (no bucket: push)`);
      }
      await save({ abortStep: 1 });
    }
    if (rec.abortStep! < 2) {
      const r = await adminRequest<{ paused: Pause | null }>(deps.admin, "POST", PATH, { abort: true });
      await save({ abortStep: 2, ...(r.paused ? { pause: r.paused, refused: r.paused.refused } : {}) });
      log(`  replicated writes resumed${r.paused ? ` (${r.paused.refused} replicated commit attempt(s) refused)` : ""}`);
    }
  } catch (e) {
    log(`  the abort stopped; its lock stays held so nothing deploys meanwhile. Re-run \`ember replicas migrate --env ${env} --abort --yes\` to resume it.`);
    throw e;
  }
  const out = await saveRecord(deps, lock, { step: "aborted", ...(rec.bookmark ? { bookmark: rec.bookmark } : {}), ...(rec.refused !== undefined ? { refused: rec.refused } : {}) });
  await lock.release();
  log(`${where}: the migration was aborted; .replicated() tables stay on push (the bucket's objects are inert). Its step-4 upload stays the latest version: run \`ember deploy\` before migrating again`);
  return out;
}

async function unlock(deps: ReplicasMigrateDeps, o: ReplicasMigrateOptions): Promise<ReplicasMigrateRecord | null> {
  const { exec, project, env, log } = deps;
  const d = await readDirectoryEnv(exec, project, env);
  if (!d?.op) {
    log(`${project}/${env}: the registry lock is free`);
    return readReplicasMigrateRecord(exec, project, env);
  }
  log(`${project}/${env}: held by ${d.op}${d.opAt !== null ? ` since ${new Date(d.opAt).toISOString()}` : ""}`);
  if (!d.op.startsWith(`${OPERATION}:`)) throw new ReplicasMigrateError(`the lock is not ember replicas migrate's: break it with that operation's --unlock`);
  if (!o.yes) throw new ReplicasMigrateError("--unlock breaks that lock: pass --yes once you are sure its holder stopped (a live holder's next step then fails)");
  const r = await exec("UPDATE environments SET dir_op = NULL, dir_op_at = NULL WHERE project = ? AND env = ? AND dir_op = ? RETURNING 1 AS ok", project, env, d.op);
  log(r.length ? "  unlocked: re-run migrate to resume (or --abort before the resume)" : "  the lock changed meanwhile; nothing was done");
  return readReplicasMigrateRecord(exec, project, env);
}

/** `--dry-run`: the groups, the estimate and the preconditions. Writes nothing (the bucket is not created). */
async function dryRun(deps: ReplicasMigrateDeps): Promise<null> {
  try {
    const s = await adminRequest<Status>(deps.admin, "GET", PATH);
    deps.log(`${deps.project}/${deps.env}: layout ${s.layout}; ${s.targets} push target(s); ${s.groups.map((g) => `${g.g} ${g.rows} row(s) ${g.bytes} bytes`).join("; ")}`);
    const rows = s.groups.reduce((n, g) => n + g.rows, 0);
    deps.log(`  estimate: snapshot and verify ≈ ${Math.max(1, Math.round(rows / 10_000))}–${Math.max(3, Math.round((rows / 10_000) * 3))} s, plus one deploy (≈ 10–30 s): a replicated-write pause of ≈ 15–35 s`);
  } catch (e) {
    deps.log(`  global:main could not be read (${(e as Error).message})`);
  }
  const fails = await preconditionFailures({ ...deps, bucket: async () => "exists" });
  deps.log(fails.length ? `  preconditions that fail now:\n${fails.map((f) => `    - ${f}`).join("\n")}` : "  every precondition holds (R2 is checked by the real run)");
  deps.log("  nothing was changed (--dry-run)");
  return null;
}
