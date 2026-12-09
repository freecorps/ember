// `ember shards directory migrate` (#218 slice 4b2′, docs/design/catalog.md §9.1, §9.2, D-53): the one step that
// buckets an existing environment, under a short planned pause of catalog registrations. No live mirror, no dual
// write, no fence: the registry's plain lock (`dir_op`) serializes the run, every step is recorded in
// `environments.dir_migrate` (times stamped by D1), and a re-run resumes from the last recorded step.
//
// Steps: preconditions → lock → PITR bookmark of `global:main` → incarnation CAS and `start` (the root adopts the
// layout `closed`; buckets refuse registrations from here) → registry layout, `root_do_id` and sentinels → the layout
// secret's deploy (the pause starts: `paused_at`) → the CLI-driven copy → verify (counts and `DocSetHash`, the tail
// re-copied when `max(rowid)` moved, the root's identity) → `open` (W5 marker; `opened_at`, the downtime, the `flip:`
// loss when `start` or `open` decided lossy) → release. `--abort` (before `open` only) undoes it, also resumably.

import { randomBytes } from "node:crypto";
import { D1_NOW_MS, DirectoryLock, DirectoryLockError, lockedMessage, readDirectoryEnv, type RegistryExec } from "./directory-registry.ts";
import { adoptRootLosses, allocateLoss, syncRootLosses } from "./directory-losses.ts";
import { directoryStatus } from "./directory.ts";
import { adminRequest, AdminApiError, type AdminTarget } from "./shards.ts";

/** The registry's sentinel row of a kind (catalog §7.3; the runtime's `SENTINEL_KEY`): its key fails `isValidShardName`. */
export const SENTINEL_KEY = "_ember catalog moved, upgrade the ember CLI";

/** A name the copy could not hold (H3): kept here, never in `global:main`. */
export interface QuarantinedName {
  shard: string;
  rowId: number;
  registeredAt: number;
}

/**
 * The admin API level this CLI's `migrate` speaks, sent with `start` and `open` (review B on #379, nm4): a runtime from
 * slice 6b′ refuses a `start` or `open` without it (409 `cli_too_old`), so an older CLI fails closed there.
 */
const MIGRATE_CLI_LEVEL = 32;

/** `environments.dir_migrate` (catalog §4.1): the migration's progress. Times are D1-stamped ms. */
export interface MigrateRecord {
  n: number;
  incarnation: string;
  /** The `dir_op` value of the run that holds the lock: a re-run finding it still held resumes as that holder. */
  holder?: string;
  step: "locked" | "bookmarked" | "started" | "deployed" | "copied" | "verified" | "opening" | "opened" | "done" | "aborting" | "aborted";
  bookmark?: string;
  bookmarkAt?: number;
  /** The version deployed before the run (`--abort` deploys it again). */
  previousVersion?: string;
  rootDoId?: string;
  /**
   * H8: the root's identity a verify found instead of `rootDoId` (its storage was reset after `start`, so it re-adopted
   * the layout `open` and records its own root-reset loss). The run then finishes lossy (catalog §9.1 step 6).
   */
  rootReset?: string;
  lossy?: boolean;
  cursor?: { after: number; end?: number; done?: number } | null;
  copied?: number;
  quarantined?: QuarantinedName[];
  pausedAt?: number;
  verified?: { count: number; sum: string; maxRowid: number };
  openedAt?: number;
  downtimeMs?: number;
  held?: number;
  loss?: number;
  keepLegacy?: boolean;
  /** `--abort`'s own progress: 1 = the previous version deployed, 2 = the root dropped its record, 3 = the registry cleared. */
  abortStep?: number;
  /** The step the abort started from, kept across its resumes (what it must undo; Gitar on #351). */
  abortFrom?: MigrateRecord["step"];
}

export interface MigrateDeps {
  exec: RegistryExec;
  project: string;
  env: string;
  admin: AdminTarget;
  /** The version serving 100% of traffic (null: a gradual split, or none) and the latest uploaded one. */
  versions(): Promise<{ deployed: string | null; latest: string | null }>;
  /** A version's directory protocol, read pinned to it (null: no bucket support, or unreadable: fail closed). */
  versionProtocol(versionId: string): Promise<number | null>;
  /** The directory protocol of the runtime the bundle gets (`runtimeDirectoryProtocol`; null: no bucket support). */
  bundleProtocol(): number | null;
  /** Step 4: an `ember deploy` under this lock that refuses unless its bundle's hash is `bundleHash` (K16 fallback). */
  deploySecret(o: { holder: string; bundleHash: string }): Promise<void>;
  /** `--abort`'s step 1: `versionId` deployed to 100% (it carries no layout secret). */
  deployVersion(versionId: string): Promise<void>;
  /** The account's Workers plan as read (R18: normally unknown). */
  plan(): Promise<"paid" | "free" | "unknown">;
  /** The schema's kinds (sentinels, §7.3). */
  schemaKinds: readonly string[];
  /** The post-deploy verification (§4.1 rule 3), after `open`. */
  verifyDeploy?(): Promise<unknown>;
  log(line: string): void;
}

export interface MigrateOptions {
  /** N from ember.json (default 32); honored only when the environment is not bucketed yet. */
  n: number;
  paidPlan: boolean;
  yes?: boolean;
  dryRun?: boolean;
  abort?: boolean;
  unlock?: boolean;
  acceptQuarantined?: boolean;
  keepLegacy?: boolean;
  dropLegacy?: boolean;
}

export class MigrateError extends Error {
  override name = "MigrateError";
}

/** Legacy rows copied per second (U2's local bench; §9.1's estimate was 15k), for `--dry-run`'s duration estimate. */
const ROWS_PER_S = 15_000;
/** Within a day of the 30-day PITR window's end, a resumed run refuses to go on before `open` (§9.1 step 2). */
const BOOKMARK_MAX_AGE_MS = 29 * 86_400_000;
/** Copy-and-verify rounds before `migrate` gives up on a `max(rowid)` that keeps moving (an old-code writer). */
const MAX_ROUNDS = 5;

const MOD = 1n << 128n;
const addSum = (a: string, b: string) => ((BigInt(`0x${a}`) + BigInt(`0x${b}`)) % MOD).toString(16).padStart(32, "0");
const ZERO = "0".repeat(32);

type Status = { layout: string; n: number | null; incarnation: string | null; root: string; dirDoId: string | null; maxRowid: number; state?: string | null; moved?: boolean; mismatch?: unknown };
type VerifyPage = { count: number; sum: string; next: number | null; maxRowid?: number; read?: number; invalid?: string[]; held?: number; unoccupied?: string[]; dirDoId?: string; state?: string | null };

export async function readMigrateRecord(exec: RegistryExec, project: string, env: string): Promise<MigrateRecord | null> {
  const [r] = await exec("SELECT dir_migrate FROM environments WHERE project = ? AND env = ?", project, env);
  return typeof r?.dir_migrate === "string" ? (JSON.parse(r.dir_migrate) as MigrateRecord) : null;
}

/** The consequences `migrate` prints before it asks for `--yes` (§9.1). */
export function migrateConsequences(env: string, n: number): string[] {
  return [
    `ember shards directory migrate --env ${env}: buckets this environment's shard catalog (N = ${n}). It will:`,
    "  - pause catalog registrations (the first commit of a shard that never registered) for the length of this step:",
    "    those shards hold their commits, clients get 1013 or 503 and resend after; registered shards and reads keep serving;",
    "  - deploy once to 100% of traffic (every Durable Object resets, WebSockets reconnect);",
    "  - make older CLIs and dashboards fail closed on this environment's whole-catalog commands; the account's dashboard",
    "    shows the environment's D1 snapshot until the bucket-aware dashboard ships (#333);",
    "  - change ctx.shards' fanOut ceiling (≈ 965 shards per invocation at N = 32) and its page size (≤ 200 rows on a",
    "    Free or unknown plan); `ember shards ls` needs the admin token;",
    `  - fix N = ${n} for good (no re-bucketing: a different N needs a new environment and an export/import);`,
    "  - there is NO rollback to the global layout after open (--abort works only before it).",
  ];
}

export async function migrateCommand(deps: MigrateDeps, o: MigrateOptions): Promise<MigrateRecord | null> {
  const { exec, project, env, log } = deps;
  const where = `${project}/${env}`;
  if (o.unlock) return unlock(deps, o);
  if (o.dropLegacy) {
    const rec = await readMigrateRecord(exec, project, env);
    if (!rec?.openedAt) throw new MigrateError(`${where}: the migration is not open; there is no legacy table to drop yet`);
    if (!o.yes) throw new MigrateError("--drop-legacy deletes global:main's legacy catalog table in batches: pass --yes");
    await adminRequest(deps.admin, "POST", "/api/_ember/shards/migration", { dropLegacy: true });
    log(`${where}: global:main deletes its legacy catalog table in batches from its alarm`);
    return rec;
  }
  if (o.dryRun) return dryRun(deps, o);
  const d = await readDirectoryEnv(exec, project, env);
  if (!d) throw new MigrateError(`the registry has no environment ${where}: deploy it first`);
  let rec = await readMigrateRecord(exec, project, env);
  if (o.abort) return abort(deps, o, rec);
  if (rec?.step === "aborting") throw new MigrateError(`${where}: an abort is in progress (step ${(rec.abortStep ?? 0) + 1} of 3): finish it with \`ember shards directory migrate --env ${env} --abort --yes\`, then migrate again`);
  if (rec?.step === "done" || (d.layout === "buckets" && (!rec || rec.step === "aborted"))) {
    log(`${where} is already bucketed${rec?.openedAt !== undefined ? ` (opened at ${iso(rec.openedAt)})` : ""}: nothing to do`);
    return rec;
  }
  const resuming = rec !== null && rec.step !== "aborted";
  const n = resuming ? rec!.n : o.n;
  if (resuming && rec!.n !== o.n) log(`  note: resuming the recorded migration at N = ${rec!.n} (ember.json asks ${o.n}); abort it to change N`);
  if (!o.yes) {
    for (const l of migrateConsequences(env, n)) log(l);
    throw new MigrateError(`re-run with --yes to migrate ${where}${resuming ? " (it resumes from its recorded step)" : ""}`);
  }
  const lock = await takeLock(deps, rec);
  try {
    const save = (patch: Partial<MigrateRecord>, stamp?: "bookmarkAt" | "pausedAt" | "openedAt") => saveRecord(deps, lock, (rec = { ...rec!, ...patch }), stamp).then((r) => (rec = r));
    // A completed abort left nothing behind (#351: the buckets wiped): a fresh run, with ember.json's N and a new
    // incarnation, so the aborted run's stale requests are refused by the root and the buckets.
    if (!rec || rec.step === "aborted") rec = { n, incarnation: `i${randomBytes(10).toString("hex")}`, step: "locked" };
    await save({ holder: lock.holder });
    // Preconditions, checked once the lock is held (§4.1 rule 1), until `start` changed something.
    if (rec.step === "locked" || rec.step === "bookmarked") await preconditions(deps, rec.n, o.paidPlan);
    if (rec.step === "locked") {
      const { deployed } = await deps.versions();
      const mark = await adminRequest<{ bookmark?: { bookmark?: string } }>(deps.admin, "POST", "/api/_ember/bookmark", { shard: "global:main", label: `migrate-${rec.incarnation}` });
      const bookmark = mark.bookmark?.bookmark;
      if (!bookmark) throw new MigrateError(`${where}: global:main's PITR bookmark could not be taken; nothing changed`);
      await save({ step: "bookmarked", bookmark, ...(deployed ? { previousVersion: deployed } : {}) }, "bookmarkAt");
      log(`  bookmark of global:main: ${bookmark}`);
    } else if (rec.bookmarkAt !== undefined && !rec.openedAt) {
      const [now] = await exec(`SELECT ${D1_NOW_MS} AS now`);
      if (Number(now?.now) - rec.bookmarkAt > BOOKMARK_MAX_AGE_MS) throw new MigrateError(`${where}: the bookmark taken at ${new Date(rec.bookmarkAt).toISOString()} is within a day of PITR's 30 days: run migrate --abort --yes, then migrate again (a fresh run takes a new bookmark)`);
    }
    if (rec.step === "bookmarked") await start(deps, lock, rec, save);
    if (rec.step === "started") {
      // K16's fallback: the deployed version's bundle, rebuilt here, by the hash the registry recorded for it.
      const { deployed, latest } = await deps.versions();
      if (!deployed || deployed !== latest) throw new MigrateError(`${where}: the latest uploaded version is not the one deployed to 100% (a gradual split or a newer upload): deploy, then re-run`);
      // The deploy rebuilds here and refuses unless its bundle is this one, so it re-uploads the deployed code.
      const [row] = await exec("SELECT bundle_hash FROM deployments WHERE project = ? AND env = ? AND version_id = ? AND bundle_hash IS NOT NULL ORDER BY id DESC LIMIT 1", project, env, deployed);
      if (typeof row?.bundle_hash !== "string") throw new MigrateError(`${where}: the registry recorded no bundle hash for the deployed version ${deployed} (an upload by an older CLI or another tool): run \`ember deploy\` once with this CLI, then re-run migrate`);
      log("  deploying the layout secret (the registration pause starts now)");
      await deps.deploySecret({ holder: lock.holder, bundleHash: row.bundle_hash });
      await save({ step: "deployed" }, "pausedAt");
    }
    for (let round = 0; rec.step === "deployed" || rec.step === "copied" || rec.step === "verified" || rec.step === "opening"; round++) {
      if (round >= MAX_ROUNDS) throw new MigrateError(`${where}: global:main's legacy table keeps growing during the migration (an older runtime still writes it); re-run once every instance runs the deployed version`);
      if (rec.step === "deployed") await copy(deps, rec, save);
      if (rec.step === "copied") await verify(deps, rec, o, save);
      if (rec.step === "verified" || rec.step === "opening") await open(deps, lock, rec, o, save);
    }
    if (rec.step === "opened") {
      rec = await save({ step: "done" });
      await lock.release();
      const mins = ((rec.downtimeMs ?? 0) / 1000).toFixed(1);
      log(`${where} is bucketed (N = ${rec.n}, incarnation ${rec.incarnation}).`);
      log(`  registration pause ${mins} s (paused ${iso(rec.pausedAt)}, opened ${iso(rec.openedAt)}), ${rec.held ?? 0} registration attempt(s) held`);
      log(`  copied ${rec.copied ?? 0} row(s); verified ${rec.verified?.count ?? 0} row(s), DocSetHash ${rec.verified?.sum ?? "-"}; bookmark ${rec.bookmark ?? "-"}`);
      if (rec.loss !== undefined) log(`  recorded loss ${rec.loss} (flip:${rec.incarnation}): acknowledge it with \`ember shards directory ack-loss ${rec.loss}\` 48 h after open`);
      if (rec.quarantined?.length) log(`  ${rec.quarantined.length} quarantined name(s) stay in the registry: \`ember shards directory status --quarantine\``);
      if (!rec.keepLegacy) log("  global:main now deletes its legacy catalog table in batches");
      await deps.verifyDeploy?.();
      return rec;
    }
    throw new MigrateError(`${where}: the migration record is at step ${rec.step}, which migrate cannot continue; see \`ember shards directory status\``);
  } catch (e) {
    // Nothing changed yet (preconditions, or the bookmark): the lock is freed. Later, it stays held (§9.1 "Abort").
    if (rec?.step === "locked") {
      await lock.release();
      throw e;
    }
    log(`  the migration stopped; its lock stays held so nothing deploys meanwhile. Re-run \`ember shards directory migrate --env ${env} --yes\` to resume, or --abort --yes before open.`);
    throw e;
  }
}

const iso = (ms: number | undefined) => (ms === undefined ? "-" : new Date(ms).toISOString());

/** Takes the registry lock, or resumes it when the recorded run still holds it (§9.1: "a re-run by the lock holder resumes"). */
async function takeLock(deps: MigrateDeps, rec: MigrateRecord | null): Promise<DirectoryLock> {
  const { exec, project, env } = deps;
  if (rec?.holder && rec.step !== "aborted" && rec.step !== "done") {
    const held = await DirectoryLock.resume(exec, project, env, rec.holder);
    if (held) return held;
  }
  const d = await readDirectoryEnv(exec, project, env);
  if (d?.op) throw new DirectoryLockError(lockedMessage(project, env, d));
  return DirectoryLock.acquire(exec, project, env, "migrate");
}

/** Writes `dir_migrate` while `lock` holds, stamping `stamp` with D1's clock (never twice for `openedAt`). */
async function saveRecord(deps: Pick<MigrateDeps, "exec" | "project" | "env">, lock: DirectoryLock, rec: MigrateRecord, stamp?: "bookmarkAt" | "pausedAt" | "openedAt"): Promise<MigrateRecord> {
  const value = stamp && !(stamp === "openedAt" && rec.openedAt !== undefined) ? `json_set(?, '$.${stamp}', ${D1_NOW_MS})` : "?";
  const [r] = await deps.exec(`UPDATE environments SET dir_migrate = ${value} WHERE project = ? AND env = ? AND dir_op = ? RETURNING dir_migrate`, JSON.stringify(rec), deps.project, deps.env, lock.holder);
  if (!r) throw new MigrateError("the directory lock was broken meanwhile (--unlock): this run stops; re-run migrate to resume");
  return JSON.parse(String(r.dir_migrate)) as MigrateRecord;
}

async function preconditions(deps: MigrateDeps, n: number, paidPlan: boolean): Promise<void> {
  const fails = await preconditionFailures(deps, n, paidPlan);
  if (fails.length) throw new MigrateError(`${deps.project}/${deps.env} cannot migrate:\n${fails.map((f) => `  - ${f}`).join("\n")}`);
}

/** §9.1 step 1's preconditions; each failure is a line (empty: all hold). */
async function preconditionFailures(deps: MigrateDeps, n: number, paidPlan: boolean): Promise<string[]> {
  const fails: string[] = [];
  const { deployed, latest } = await deps.versions();
  if (!deployed) fails.push("no single version serves 100% of traffic (a gradual split is active, or nothing is deployed)");
  else {
    if (deployed !== latest) fails.push("the latest uploaded version is not the deployed one");
    if ((await deps.versionProtocol(deployed)) === null) fails.push(`the deployed version ${deployed} has no bucket support (or its capabilities could not be read)`);
  }
  if (deps.bundleProtocol() === null) fails.push("the bundle built here has no bucket support (its @freecorps/ember-runtime declares no directory protocol)");
  const plan = await deps.plan();
  if (n > 32 && !(plan === "paid" || (paidPlan && plan !== "free"))) fails.push(`N = ${n} needs a Paid Workers plan: set directory.paidPlan: true in ember.json (the plan reads as ${plan})`);
  try {
    const s = await adminRequest<Status>(deps.admin, "GET", "/api/_ember/shards/migration");
    if (s.root === "unknown") fails.push("the directory root could not be read");
    if (typeof s.mismatch === "string" && s.mismatch) fails.push(`the directory root refuses every call: ${s.mismatch}`);
    if (s.layout === "buckets" && s.state !== "closed") fails.push("the runtime already reports the buckets layout");
  } catch (e) {
    fails.push(`global:main and the root could not be read (${(e as Error).message})`);
  }
  return fails;
}

/** Step 3: the incarnation CAS, `start`, then the registry's layout, `root_do_id` and the sentinels. */
async function start(deps: MigrateDeps, lock: DirectoryLock, rec: MigrateRecord, save: (p: Partial<MigrateRecord>) => Promise<MigrateRecord>): Promise<void> {
  const { exec, project, env } = deps;
  const [won] = await exec("UPDATE environments SET dir_incarnation = ?, dir_buckets = ? WHERE project = ? AND env = ? AND dir_incarnation IS NULL AND dir_op = ? RETURNING dir_incarnation", rec.incarnation, rec.n, project, env, lock.holder);
  if (!won) {
    const d = await readDirectoryEnv(exec, project, env);
    if (d?.incarnation !== rec.incarnation || d.n !== rec.n) throw new MigrateError(`${project}/${env}: the registry reserved incarnation ${String(d?.incarnation)} (n = ${String(d?.n)}), not this migration's ${rec.incarnation}`);
  }
  const r = await adminRequest<{ lossy: boolean }>(deps.admin, "POST", "/api/_ember/shards/migration", { start: true, n: rec.n, incarnation: rec.incarnation, cli: MIGRATE_CLI_LEVEL });
  const s = await adminRequest<Status>(deps.admin, "GET", "/api/_ember/shards/migration");
  if (!s.dirDoId) throw new MigrateError(`${project}/${env}: the directory root reported no identity after start; re-run`);
  await exec("UPDATE environments SET dir_layout = 'buckets', root_do_id = ? WHERE project = ? AND env = ? AND dir_op = ?", s.dirDoId, project, env, lock.holder);
  const kinds = new Set(deps.schemaKinds);
  for (const k of await exec("SELECT DISTINCT kind FROM shards WHERE project = ? AND env = ? AND key != ?", project, env, SENTINEL_KEY)) kinds.add(String(k.kind));
  for (const k of [...kinds].sort()) await exec("INSERT INTO shards (project, env, shard, kind, key, reported_at) VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT (project, env, shard) DO NOTHING", project, env, `${k}:${SENTINEL_KEY}`, k, SENTINEL_KEY);
  await save({ step: "started", lossy: r.lossy, rootDoId: s.dirDoId });
  deps.log(`  started: the root adopted n = ${rec.n}, incarnation ${rec.incarnation} (closed)${r.lossy ? "; lossy (no registry, or global:main was restored before)" : ""}; ${kinds.size} sentinel(s)`);
}

/** Step 5: the CLI-driven copy, one batch per call, the cursor and the quarantine in `dir_migrate`. */
async function copy(deps: MigrateDeps, rec: MigrateRecord, save: (p: Partial<MigrateRecord>) => Promise<MigrateRecord>): Promise<void> {
  let cursor = rec.cursor ?? { after: 0 };
  let copied = rec.copied ?? 0;
  const quarantined = new Map((rec.quarantined ?? []).map((q) => [q.rowId, q]));
  for (;;) {
    const r = await adminRequest<{ next: { after: number; end?: number; done?: number } | null; copied: number; quarantined: QuarantinedName[] }>(deps.admin, "POST", "/api/_ember/shards/migration", { copy: true, n: rec.n, incarnation: rec.incarnation, ...cursor });
    copied += r.copied;
    for (const q of r.quarantined) quarantined.set(q.rowId, q);
    const done = r.next === null;
    if (r.next) cursor = r.next;
    await save({ cursor, copied, quarantined: [...quarantined.values()], ...(done ? { step: "copied" as const } : {}) });
    if (done) return;
  }
}

/** Sums every page of one side of `GET /shards/migration/verify`. */
async function sumSide(admin: AdminTarget, side: "legacy" | "buckets"): Promise<{ count: number; sum: string; read: number; held: number; invalid: string[]; unoccupied: string[]; first: VerifyPage; last: VerifyPage }> {
  let at = 0;
  let out = { count: 0, sum: ZERO, read: 0, held: 0, invalid: [] as string[], unoccupied: [] as string[] };
  let first: VerifyPage | null = null;
  for (;;) {
    const p = await adminRequest<VerifyPage>(admin, "GET", `/api/_ember/shards/migration/verify?side=${side}&${side === "legacy" ? "after" : "from"}=${at}`);
    first ??= p;
    out = { count: out.count + p.count, sum: addSum(out.sum, p.sum), read: out.read + (p.read ?? 0), held: out.held + (p.held ?? 0), invalid: [...out.invalid, ...(p.invalid ?? [])], unoccupied: [...out.unoccupied, ...(p.unoccupied ?? [])] };
    if (p.next === null) return { ...out, first, last: p };
    at = p.next;
  }
}

/** Step 6: both sides' `{ count, DocSetHash }`, the tail when `max(rowid)` moved, the root's identity and state (H8). */
async function verify(deps: MigrateDeps, recIn: MigrateRecord, o: MigrateOptions, save: (p: Partial<MigrateRecord>) => Promise<MigrateRecord>): Promise<void> {
  let rec = recIn;
  const where = `${deps.project}/${deps.env}`;
  const legacy = await sumSide(deps.admin, "legacy");
  const maxRowid = legacy.first.maxRowid ?? 0;
  if ((legacy.last.maxRowid ?? 0) !== maxRowid || maxRowid > (rec.cursor?.after ?? 0)) {
    deps.log(`  global:main's legacy table grew to rowid ${legacy.last.maxRowid ?? maxRowid} during the migration: copying the tail`);
    await save({ step: "deployed" });
    return;
  }
  const buckets = await sumSide(deps.admin, "buckets");
  const id = buckets.first.dirDoId;
  if (typeof id !== "string" || !id) throw new MigrateError(`${where}: the directory root reported no identity; re-run`);
  if (id !== rec.rootDoId && id !== rec.rootReset) {
    // H8 (§9.1 step 6): the root's storage was reset after `start`. It re-adopted the layout `open` (so `--abort` is
    // refused, and its buckets may already hold registrations a wipe would lose) and records its own root-reset loss:
    // the run finishes lossy. The `flip:` loss is recorded and mirrored before `open`, the tail copied (the copy is
    // idempotent and never overwrites a registration), and the counts are not compared (registrations since the reset
    // make them differ by design).
    deps.log(`  the directory root's storage was reset since start (identity ${id}, recorded ${String(rec.rootDoId)}): it re-adopted the layout open; the migration finishes lossy (flip:${rec.incarnation})`);
    rec = await save({ lossy: true, rootReset: id });
  }
  const reset = rec.rootReset !== undefined;
  if (!reset && buckets.first.state !== "closed") throw new MigrateError(`${where}: the directory root is not closed (${String(buckets.first.state)}); run migrate --abort --yes, then migrate again`);
  if (!reset && buckets.unoccupied.length) throw new MigrateError(`${where}: the directory root's occupancy misses ${buckets.unoccupied.length} group(s) the buckets hold (${buckets.unoccupied.slice(0, 10).join(", ")}): the reader would skip them after open. Nothing was opened; run migrate --abort --yes, then migrate again`);
  if (!reset && (buckets.count !== legacy.count || buckets.sum !== legacy.sum)) {
    throw new MigrateError(`${where}: verify failed: the legacy table holds ${legacy.count} row(s) (DocSetHash ${legacy.sum}), the buckets ${buckets.count} (DocSetHash ${buckets.sum}). Nothing was opened; re-run migrate (the copy is idempotent), or --abort`);
  }
  const q = rec.quarantined ?? [];
  if (q.length && !o.acceptQuarantined) {
    throw new MigrateError(`${where}: ${q.length} legacy name(s) cannot be held by the catalog: ${q.slice(0, 20).map((x) => JSON.stringify(x.shard)).join(", ")}${q.length > 20 ? ", …" : ""}. Re-run with --accept-quarantined to open anyway (they stay in the registry; the #203 guard and the audit scrub keep refusing on them)`);
  }
  await save({ step: "verified", verified: { count: legacy.count, sum: legacy.sum, maxRowid } });
  deps.log(`  verified: ${legacy.count} row(s) on both sides, DocSetHash ${legacy.sum}`);
}

/**
 * Step 7: the `flip:` loss when `start` decided lossy, then `open` (the W5 marker, the root `open`), then `opened_at`
 * and the held count. §4.4: "if the registry cannot record it, `migrate` does not `open`", so the loss is in the
 * registry and the root before any reader can see the bucketed catalog (review A on #365, M1); only an `open` that
 * newly answers lossy (a restore between `start` and `open`, which §4.6 refuses) records it after.
 */
async function open(deps: MigrateDeps, lock: DirectoryLock, rec: MigrateRecord, o: MigrateOptions, save: (p: Partial<MigrateRecord>, stamp?: "openedAt") => Promise<MigrateRecord>): Promise<void> {
  if (rec.lossy === true && rec.loss === undefined) rec = await save({ loss: await recordFlipLoss(deps, rec.incarnation, lock) });
  // Recorded before the POST: from here the runtime may have opened even if its answer is lost, so --abort refuses (#351 M1).
  if (rec.step !== "opening") rec = await save({ step: "opening" });
  let r: { lossy: boolean };
  try {
    r = await adminRequest<{ lossy: boolean }>(deps.admin, "POST", "/api/_ember/shards/migration", { open: true, incarnation: rec.incarnation, maxRowid: rec.verified!.maxRowid, cli: MIGRATE_CLI_LEVEL, ...(o.keepLegacy ? { keepLegacy: true } : {}) });
  } catch (e) {
    if (e instanceof AdminApiError && e.code === "rowid_moved") {
      deps.log("  global:main's legacy table grew after the verify: copying the tail and verifying again");
      await save({ step: "deployed" });
      return;
    }
    throw e;
  }
  const lossy = r.lossy || rec.lossy === true;
  rec = await save({ lossy, ...(o.keepLegacy ? { keepLegacy: true } : {}) }, "openedAt");
  const held = (await sumSide(deps.admin, "buckets")).held;
  const loss = lossy ? (rec.loss ?? (await recordFlipLoss(deps, rec.incarnation, lock))) : undefined;
  await save({ step: "opened", held, downtimeMs: rec.openedAt! - rec.pausedAt!, ...(loss !== undefined ? { loss } : {}) });
}

/**
 * The `legacy` loss `migrate` records at `open` when lossy (catalog §4.4, cause `flip:<incarnation>`): allocated once
 * by its cause through the registry's allocator (slice 5a′, `allocateLoss`), seeded with the root's counter, then
 * mirrored to the root with any registry loss it lacks (BB5). A failure keeps the step at `opening`, so a re-run
 * records and sends it again.
 */
export async function recordFlipLoss(deps: Pick<MigrateDeps, "exec" | "project" | "env" | "admin" | "log">, incarnation: string, lock: DirectoryLock): Promise<number> {
  const status = await directoryStatus(deps.admin);
  const root = status?.losses ?? null;
  if (root) await adoptRootLosses(deps.exec, deps.project, deps.env, incarnation, root);
  const loss = await allocateLoss(deps.exec, { project: deps.project, env: deps.env, incarnation, cause: `flip:${incarnation}`, kind: "legacy", scope: "all", gen: null, seed: root?.since ?? 0, holder: lock.holder }).catch((e: unknown) => {
    throw new MigrateError(`${deps.project}/${deps.env}: the registry did not record the migration's loss (flip:${incarnation}): ${(e as Error).message}; re-run migrate to record it`);
  });
  await syncRootLosses({ exec: deps.exec, project: deps.project, env: deps.env, incarnation, admin: deps.admin, status, log: deps.log });
  return loss;
}

/** `--abort` (§9.1 "Abort"), before `open` only, each step recorded so a crashed abort resumes. */
async function abort(deps: MigrateDeps, o: MigrateOptions, rec: MigrateRecord | null): Promise<MigrateRecord | null> {
  const { exec, project, env, log } = deps;
  const where = `${project}/${env}`;
  if (!rec || rec.step === "aborted") {
    log(`${where}: no migration to abort`);
    return rec;
  }
  const opened = `${where}: the migration is open: there is no rollback to the global layout after open (restore global:main from bookmark ${rec.bookmark ?? "-"} only with --allow-catalog-rollback)`;
  if (rec.openedAt !== undefined || rec.step === "opened" || rec.step === "done") throw new MigrateError(opened);
  // `open` may have run though its answer was lost (#351 M1): nothing is deployed before the runtime says it did not.
  const finish = `; run \`ember shards directory migrate --env ${env} --yes\` to finish it`;
  if (rec.step !== "locked") {
    const s = await adminRequest<Status>(deps.admin, "GET", "/api/_ember/shards/migration");
    // H8 (§9.1 step 6): a root reset after `start` re-adopted the layout `open`, though nothing opened; `migrate`
    // finishes such a run lossy (review B on #379, nn2).
    if (s.moved !== true && s.state === "open" && rec.rootDoId !== undefined && typeof s.dirDoId === "string" && s.dirDoId !== rec.rootDoId) {
      throw new MigrateError(`${where}: the directory root's storage was reset after start (identity ${s.dirDoId}, start recorded ${rec.rootDoId}): it re-adopted the layout open, so the run cannot be aborted${finish} lossy`);
    }
    if (s.moved === true || s.state === "open") throw new MigrateError(`${opened}${s.moved === true && rec.step !== "aborting" ? finish : ""}`);
    // The marker is written before the root opens: only a runtime that says `moved: false` proves an `open` did not run.
    if (rec.step === "opening" && s.moved !== false) throw new MigrateError(`${where}: the migration's open was sent and may have run${finish}`);
  }
  if (!o.yes) throw new MigrateError(`--abort deploys the previously deployed version (${rec.previousVersion ?? "unknown"}) to 100%, wipes what the copy wrote, and returns ${where} to the global layout: pass --yes`);
  const lock = await takeLock(deps, rec);
  const save = (patch: Partial<MigrateRecord>) => saveRecord(deps, lock, (rec = { ...rec!, ...patch }));
  // Kept in the record before anything runs, so a resumed abort undoes what the first attempt had to (an abort record
  // from before this field: unknown, so the redeploy runs).
  const from = rec.step === "aborting" ? rec.abortFrom : rec.step;
  try {
    await save({ step: "aborting", holder: lock.holder, ...(from ? { abortFrom: from } : {}) });
    const stepped = rec.abortStep ?? 0;
    if (stepped < 1) {
      // Only once the layout secret may have been deployed (step 4 started) is there a version to undo.
      if ((from !== "locked" && from !== "bookmarked") || rec.pausedAt !== undefined) {
        if (!rec.previousVersion) throw new MigrateError(`${where}: the version deployed before the migration is unknown; deploy it by hand, then --abort again`);
        await deps.deployVersion(rec.previousVersion);
        log(`  deployed ${rec.previousVersion} again (no layout secret)`);
      }
      await save({ abortStep: 1 });
    }
    // The root's record, then every bucket's rows, 32 per call (#351 B1, M2). A run that stopped before its bookmark
    // never sent `start`: the runtime holds nothing of it, so there is nothing to ask.
    if (rec.abortStep! < 2) {
      for (let at: number | null = from === "locked" ? null : 0; at !== null; ) {
        at = (await adminRequest<{ next: number | null }>(deps.admin, "POST", "/api/_ember/shards/migration", { abort: true, incarnation: rec.incarnation, n: rec.n, from: at })).next;
      }
      await save({ abortStep: 2 });
    }
    if (rec.abortStep! < 3) {
      // A `flip:` loss recorded before `open` (step 7) goes with the layout: the catalog never opened, so nothing was lost;
      // the environment is `global` again, which holds no loss (§4.4). The root dropped its copy in step 2.
      await exec("DELETE FROM dir_losses WHERE project = ? AND env = ? AND incarnation = ? AND EXISTS (SELECT 1 FROM environments WHERE project = ? AND env = ? AND dir_op = ?)", project, env, rec.incarnation, project, env, lock.holder);
      await exec("UPDATE environments SET dir_layout = NULL, dir_buckets = NULL, dir_incarnation = NULL, root_do_id = NULL, dir_loss_since = 0, dir_loss_acked = 0 WHERE project = ? AND env = ? AND dir_op = ?", project, env, lock.holder);
      await exec("DELETE FROM shards WHERE project = ? AND env = ? AND key = ?", project, env, SENTINEL_KEY);
      await save({ abortStep: 3 });
    }
  } catch (e) {
    // The environment is mid-migration (a layout secret or the root's `closed` record may be live): the lock stays held,
    // so no deploy re-sends the layout meanwhile, and a re-run of --abort resumes at the step that failed.
    log(`  the abort stopped at step ${(rec.abortStep ?? 0) + 1} of 3; its lock stays held so nothing deploys meanwhile. Re-run \`ember shards directory migrate --env ${env} --abort --yes\` to resume it.`);
    throw e;
  }
  // n and the incarnation stay for the record; a re-run starts fresh (the buckets are empty again).
  const out = await saveRecord(deps, lock, { n: rec.n, incarnation: rec.incarnation, step: "aborted", ...(rec.quarantined ? { quarantined: rec.quarantined } : {}) });
  await lock.release();
  log(`${where}: the migration was aborted; the environment is back in the global layout`);
  return out;
}

/** `--unlock --yes`: breaks a crashed holder's lock (it prints the holder first). */
async function unlock(deps: MigrateDeps, o: MigrateOptions): Promise<MigrateRecord | null> {
  const { exec, project, env, log } = deps;
  const d = await readDirectoryEnv(exec, project, env);
  if (!d?.op) {
    log(`${project}/${env}: the directory lock is free`);
    return readMigrateRecord(exec, project, env);
  }
  log(`${project}/${env}: held by ${d.op}${d.opAt !== null ? ` since ${new Date(d.opAt).toISOString()}` : ""}`);
  if (!o.yes) throw new MigrateError("--unlock breaks that lock: pass --yes once you are sure its holder stopped (a live holder's next step then fails)");
  const r = await exec("UPDATE environments SET dir_op = NULL, dir_op_at = NULL WHERE project = ? AND env = ? AND dir_op = ? RETURNING 1 AS ok", project, env, d.op);
  log(r.length ? "  unlocked: re-run migrate to resume (or --abort before open)" : "  the lock changed meanwhile; nothing was done");
  return readMigrateRecord(exec, project, env);
}

/** `--dry-run`: the legacy row count, the names the catalog cannot hold, the estimate and the preconditions. Writes nothing. */
async function dryRun(deps: MigrateDeps, o: MigrateOptions): Promise<null> {
  const legacy = await sumSide(deps.admin, "legacy");
  const rows = legacy.read;
  const copyS = rows / ROWS_PER_S;
  deps.log(`${deps.project}/${deps.env}: ${rows} legacy catalog row(s); ${legacy.invalid.length} name(s) the catalog cannot hold${legacy.invalid.length ? `: ${legacy.invalid.slice(0, 20).map((x) => JSON.stringify(x)).join(", ")}` : ""}`);
  deps.log(`  estimate: copy ≈ ${copyS.toFixed(1)} s, verify ≈ ${(rows / 50_000 + 1).toFixed(1)} s; registration pause ≈ ${Math.round(15 + copyS)}–${Math.round(45 + copyS * 1.5)} s (dominated by the deploy below 100k rows)`);
  const fails = await preconditionFailures(deps, o.n, o.paidPlan);
  deps.log(fails.length ? `  preconditions that fail now:\n${fails.map((f) => `    - ${f}`).join("\n")}` : "  every precondition holds");
  deps.log("  nothing was changed (--dry-run)");
  return null;
}
