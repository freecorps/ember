// The Worker instance and recreated Workers (#218 slice 4b3, docs/design/catalog.md §7.3, §4.1; D-53).
//
// - `EMBER_INSTANCE_ID` is a random secret the CLI reserves in the registry with a compare-and-set on
//   `instance_id IS NULL` before any upload carries it; a CLI that loses the race uploads the winner's value.
// - `shard_ns_id` is the `Shard` class's Durable Object namespace id the instance was delivered to (m4): Cloudflare
//   assigns it, a restore cannot roll it back, and a recreated Worker gets a new one. It is recorded once a deploy
//   delivered the instance (or once a deploy saw the instance live), so "no namespace recorded" also means "the
//   reserved instance may never have reached the Worker".
// - The recreation check (`checkInstance`) compares the live Worker with the registry. Anything it cannot read is a
//   skip with a note, never a reset (W3). A candidate (the secret missing, or a different hash) is corroborated by the
//   namespace id: the same one means a secret removed by hand (refused, `reregister --secrets-only` repairs it), another
//   one a recreated Worker (reset when the new Worker is empty, else refused until `prune --previous-instance`).
// - A confirmed recreation resets the directory columns and reserves the new instance in one compare-and-set on the
//   instance id the check read, so no crash can leave the reset without the new `instance_at`.
// - `ember destroy` forgets the environment's catalog after the Worker is gone; `prune --previous-instance` deletes the
//   D1 rows reported before `instance_at` and records itself in the registry's `audit_log`.

import { createHash, randomBytes } from "node:crypto";
import { SENTINEL_KEY } from "./directory-migrate.ts";
import { heldLock } from "./deploy-lease.ts";
import { D1_NOW_MS, DirectoryLock, readDirectoryEnv, type DirectoryEnv, type RegistryExec } from "./directory-registry.ts";
import type { MigrationStatus } from "./directory.ts";
import type { ReadVersionDirectory } from "./deploy/directory.ts";

export const INSTANCE_SECRET = "EMBER_INSTANCE_ID";

/** The capabilities' instance hash of an `EMBER_INSTANCE_ID` (runtime admin-api.ts `directoryCapabilities`). */
export const instanceHash = (id: string) => createHash("sha256").update(`ember-instance:${id}`).digest("hex").slice(0, 32);

const newInstanceId = () => randomBytes(16).toString("hex");

/** The Worker as the Cloudflare API lists it (`fetchCurrentState`). */
export interface LiveWorker {
  exists: boolean;
  /** Secret names (their values are never readable). */
  secrets: readonly string[];
  /** The `Shard` class's Durable Object namespace id; null when it is not listed. */
  shardNs: string | null;
  activeVersions: ReadonlyArray<{ version_id: string }>;
}

/**
 * What the recreation check found (§7.3):
 * - `reserve`: the registry holds no instance (a Worker that predates this check, or a new one): reserve one; or the
 *   Worker does not exist and the registry holds nothing but an instance: adopt it;
 * - `stale`: the Worker does not exist and the registry still holds a previous Worker's state (W4): confirmed;
 * - `ok`: not a candidate;
 * - `skip`: something could not be read (W3): not a candidate, nothing reset;
 * - `undelivered`: the secret is missing and no namespace was ever recorded: the reservation never reached the Worker
 *   (on an environment with directory state, only when the Worker's directory is the registry's: else `foreign`);
 * - `unrecorded`: the secret is present, the deployed version reports no instance, and no namespace was ever recorded
 *   (an upload that carried it but was never deployed): the live namespace is recorded, unresolved this run;
 * - `foreign`: no namespace was ever recorded and the Worker is not provably the registry's (a deployed version
 *   reports another instance, or its directory is another one): refused until `prune --previous-instance` confirms it;
 * - `removed` / `drift`: a candidate on the registry's namespace, so the same Worker: its secret is gone (removed by
 *   hand) or a deployed version reports another instance (a rollback, another tool's deploy, a value changed by hand);
 *   the registry's value is re-sent (V3's repair; D-68, catalog.md "Slice 4b3 as built");
 * - `recreated`: a candidate on another namespace, `data` when the new Worker's `global:main` or root holds data.
 */
export type InstanceCheck =
  | { kind: "reserve" | "stale" | "ok" | "undelivered" | "unrecorded" | "removed" | "drift" }
  | { kind: "skip"; reason: string }
  | { kind: "foreign"; why: string }
  | { kind: "recreated"; data: boolean };

export interface InstanceCheckInputs {
  exec: RegistryExec;
  project: string;
  env: string;
  d: DirectoryEnv;
  live: LiveWorker;
  readVersion: ReadVersionDirectory;
  /** `GET /shards/migration` (`directoryStatus`): null on a 404 (a runtime without the endpoint). */
  migration(): Promise<MigrationStatus | null>;
}

/**
 * The registry holds state of a previous Worker for this environment: directory columns, a recorded root or namespace,
 * or D1 shard rows. An instance alone is not: it is this CLI's own reservation (a create that failed after it, or a
 * Worker deleted before it reported anything), which the new Worker can carry as well (`reserve` adopts it).
 */
export async function staleRegistry(exec: RegistryExec, project: string, env: string): Promise<boolean> {
  const rows = await exec(
    "SELECT 1 AS x FROM environments WHERE project = ? AND env = ? AND (dir_layout IS NOT NULL OR dir_buckets IS NOT NULL OR dir_incarnation IS NOT NULL OR dir_migrate IS NOT NULL OR dir_gen_map IS NOT NULL OR dir_born <> 0 OR dir_gen <> 0 OR dir_loss_since <> 0 OR root_do_id IS NOT NULL OR shard_ns_id IS NOT NULL) " +
      "UNION ALL SELECT 1 AS x FROM (SELECT 1 FROM shards WHERE project = ? AND env = ? LIMIT 1)",
    project, env, project, env,
  );
  return rows.length > 0;
}

/** The recreation check (§7.3). It writes nothing. */
export async function checkInstance(o: InstanceCheckInputs): Promise<InstanceCheck> {
  const { d, live } = o;
  // Strategy `create` (W4): any state left by a previous Worker is a confirmed recreation, without further checks.
  if (!live.exists) return (await staleRegistry(o.exec, o.project, o.env)) ? { kind: "stale" } : { kind: "reserve" };
  if (d.instanceId === null) return { kind: "reserve" };
  // Only once the deployed version reports `capabilities-directory` (W3); every unknown is a skip.
  if (!live.activeVersions.length) return { kind: "skip", reason: "no active version" };
  const hashes = new Set<string | null>();
  for (const { version_id: v } of live.activeVersions) {
    const r = await o.readVersion(v);
    if ("error" in r) return { kind: "skip", reason: `the capabilities of version ${v} could not be read (${r.error})` };
    if (r.absent) return { kind: "skip", reason: `version ${v} does not report capabilities.directory` };
    hashes.add(r.instance);
  }
  if (hashes.size > 1) return { kind: "skip", reason: "the versions of a gradual split disagree on the instance" };
  const missing = !live.secrets.includes(INSTANCE_SECRET);
  const deployed = [...hashes][0] ?? null;
  if (!missing && deployed === instanceHash(d.instanceId)) return { kind: "ok" };
  // A candidate. Corroborated by the `Shard` namespace id (m4), never by a Durable Object's stored identity.
  if (d.shardNsId === null) {
    // A non-null foreign instance never came from the registry: the Worker is not provably the registry's.
    if (!missing && deployed !== null) return { kind: "foreign", why: "runs another EMBER_INSTANCE_ID than the registry's" };
    if (!missing) return { kind: "unrecorded" };
    // The reservation never reached a Worker: on an environment with directory state, only the registry's own
    // directory may receive it (and the directory secrets re-sent with it).
    if (d.layout === "buckets" || d.rootDoId !== null) {
      const s = await migrationOf(o);
      if ("kind" in s) return s;
      if (s.layout !== d.layout || (d.rootDoId !== null && s.dirDoId !== d.rootDoId)) {
        return { kind: "foreign", why: `has no EMBER_INSTANCE_ID, and its directory (layout ${s.layout}, root ${s.dirDoId ?? "none"}) is not the registry's (layout ${d.layout}, root ${d.rootDoId ?? "none"})` };
      }
    }
    return { kind: "undelivered" };
  }
  if (live.shardNs === null) return { kind: "skip", reason: "the Worker's Shard namespace is not listed" };
  if (live.shardNs === d.shardNsId) return { kind: missing ? "removed" : "drift" };
  const s = await migrationOf(o);
  if ("kind" in s) return s;
  if (s.root === "unknown" || s.maxRowid === null) return { kind: "skip", reason: "the new Worker's directory root or global:main could not be read" };
  return { kind: "recreated", data: s.layout === "buckets" || s.root !== "none" || s.maxRowid > 0 };
}

/** `GET /shards/migration`, or the skip an unknown is (W3). */
async function migrationOf(o: InstanceCheckInputs): Promise<MigrationStatus | { kind: "skip"; reason: string }> {
  try {
    return (await o.migration()) ?? { kind: "skip", reason: "GET /api/_ember/shards/migration answered 404" };
  } catch (e) {
    return { kind: "skip", reason: `GET /api/_ember/shards/migration could not be read (${(e as Error).message})` };
  }
}

/**
 * Reserves an instance id when the registry holds none (V6): `fresh` (a new Worker) stamps `instance_at` with D1's
 * clock; a Worker that predates the check keeps it (0: no recreation confirmed). A namespace recorded for no instance
 * is dropped with it (it is recorded again once this one is delivered). Returns the registry's value after it: this
 * attempt's, or the winner's.
 */
export async function reserveInstance(exec: RegistryExec, project: string, env: string, o: { fresh: boolean }): Promise<string> {
  const [r] = await exec(
    `UPDATE environments SET instance_id = ?, instance_at = ${o.fresh ? D1_NOW_MS : "instance_at"}, shard_ns_id = NULL WHERE project = ? AND env = ? AND instance_id IS NULL RETURNING instance_id`,
    newInstanceId(), project, env,
  );
  if (r) return String(r.instance_id);
  const d = await readDirectoryEnv(exec, project, env);
  if (!d?.instanceId) throw new Error(`${project}/${env}: the registry's instance id could not be reserved`);
  return d.instanceId;
}

/** The directory columns a recreation or a destroy resets (never `dir_op`: a holder's lock stays its own). */
const RESET =
  "dir_layout = NULL, dir_buckets = NULL, dir_incarnation = NULL, dir_born = 0, dir_pending_default = 0, dir_gen = 0, dir_gen_map = NULL, " +
  "dir_loss_since = 0, dir_loss_acked = 0, dir_migrate = NULL, root_do_id = NULL, shard_ns_id = NULL, worker_created_at = NULL";

/**
 * A confirmed recreation (§7.3, W4): resets every directory column, `root_do_id` and `shard_ns_id` and reserves a new
 * instance (`instance_at` = D1's clock) in one compare-and-set on the instance id the check read (`seen`). A run that
 * loses it (another one confirmed first) adopts the registry's value. `dropSentinels` (the reset of a Worker that does
 * not exist, strategy `create`): the run that won also deletes the environment's sentinel rows, which belong to the
 * reset state; a deploy to the environment once bucketed again re-inserts them before its upload (review A on #390,
 * A-m3). A live recreated Worker's confirmation (prune, or a deploy's) keeps them, as before.
 */
export async function confirmRecreation(exec: RegistryExec, project: string, env: string, seen: string | null, o: { dropSentinels?: boolean } = {}): Promise<string> {
  const [r] = await exec(
    `UPDATE environments SET ${RESET}, instance_id = ?, instance_at = ${D1_NOW_MS} WHERE project = ? AND env = ? AND instance_id IS ? RETURNING instance_id`,
    newInstanceId(), project, env, seen,
  );
  if (r) {
    if (o.dropSentinels) await exec("DELETE FROM shards WHERE project = ? AND env = ? AND key = ?", project, env, SENTINEL_KEY);
    return String(r.instance_id);
  }
  const d = await readDirectoryEnv(exec, project, env);
  if (!d?.instanceId) throw new Error(`${project}/${env}: the registry changed during the recreation's reset; nothing was uploaded, deploy again`);
  return d.instanceId;
}

/** Records the namespace `instanceId` was delivered to, unless one is recorded or the instance changed meanwhile. */
export async function recordNamespace(exec: RegistryExec, project: string, env: string, instanceId: string, shardNs: string): Promise<void> {
  await exec("UPDATE environments SET shard_ns_id = ? WHERE project = ? AND env = ? AND instance_id = ? AND shard_ns_id IS NULL", shardNs, project, env, instanceId);
}

/** D1 rows deleted per statement (destroy, prune): one statement stays far below D1's limits. */
const DELETE_BATCH = 5_000;

/** Every D1 `shards` row of the environment, sentinels included (`ember destroy`), in batches. Returns the count. */
async function deleteAllShardRows(exec: RegistryExec, project: string, env: string): Promise<number> {
  let n = 0;
  for (;;) {
    const rows = await exec(`DELETE FROM shards WHERE rowid IN (SELECT rowid FROM shards WHERE project = ? AND env = ? LIMIT ${DELETE_BATCH}) RETURNING 1 AS x`, project, env);
    n += rows.length;
    if (rows.length < DELETE_BATCH) return n;
  }
}

/** Shard names per `DELETE … IN (…)`: D1 binds at most 100 parameters per statement. */
const NAMES_PER_DELETE = 90;

/**
 * `prune --previous-instance`'s deletion: the D1 rows reported before `below` (ms) that the live Worker's catalog does
 * not list (`keep`), sentinels kept. A shard of the live Worker that reported before the confirmation and went idle
 * never reports again (no periodic report, §7.5), so its row stays. Keyset pages on the shard name; returns the count.
 */
export async function deletePreviousRows(exec: RegistryExec, project: string, env: string, below: number, keep: ReadonlySet<string>): Promise<number> {
  let n = 0;
  for (let after = ""; ; ) {
    const page = await exec(
      `SELECT shard FROM shards WHERE project = ? AND env = ? AND shard > ? AND reported_at < ? AND key <> ? ORDER BY shard LIMIT ${DELETE_BATCH}`,
      project, env, after, below, SENTINEL_KEY,
    );
    const gone = page.map((r) => String(r.shard)).filter((x) => !keep.has(x));
    for (let i = 0; i < gone.length; i += NAMES_PER_DELETE) {
      const names = gone.slice(i, i + NAMES_PER_DELETE);
      const rows = await exec(
        `DELETE FROM shards WHERE project = ? AND env = ? AND reported_at < ? AND key <> ? AND shard IN (${names.map(() => "?").join(", ")}) RETURNING 1 AS x`,
        project, env, below, SENTINEL_KEY, ...names,
      );
      n += rows.length;
    }
    if (page.length < DELETE_BATCH) return n;
    after = String(page.at(-1)!.shard);
  }
}

/**
 * `ember destroy`'s registry step, after the Worker's deletion succeeded (§7.3): the environment's `shards` rows
 * (sentinels included), `shard_buckets`, `dir_deployments`, `due_armed`, `gidx_builds`, `gidx_accepted` and `proj_versions` rows, and its directory, instance, `root_do_id` and
 * `shard_ns_id` columns. Idempotent: a destroy that crashed in it is completed by its re-run. The environment's row
 * itself and its deploy history stay. The reset is a compare-and-set on both locks being free (the directory's, and a
 * deploy's that is not over): whoever took one since `destroy` checked keeps its state, and nothing is deleted (an error naming it).
 */
export async function forgetEnvironment(exec: RegistryExec, project: string, env: string): Promise<number> {
  // A lock released between the compare-and-set and the read: the reset is tried again before anything is deleted.
  for (let attempt = 0; ; attempt++) {
    const [reset] = await exec(`UPDATE environments SET ${RESET}, instance_id = NULL, instance_at = 0 WHERE project = ? AND env = ? AND dir_op IS NULL AND (deploy_op IS NULL OR deploy_op_until <= ${D1_NOW_MS}) RETURNING 1 AS ok`, project, env);
    if (reset) break;
    if (!(await readDirectoryEnv(exec, project, env))) break;
    const by = await heldLock(exec, project, env);
    if (by) throw new Error(by);
    if (attempt === 2) throw new Error(`${project}/${env}: the registry's directory state could not be reset (its locks kept changing)`);
  }
  const n = await deleteAllShardRows(exec, project, env);
  await exec("DELETE FROM shard_buckets WHERE project = ? AND env = ?", project, env);
  await exec("DELETE FROM dir_deployments WHERE project = ? AND env = ?", project, env);
  await exec("DELETE FROM due_armed WHERE project = ? AND env = ?", project, env);
  await exec("DELETE FROM gidx_builds WHERE project = ? AND env = ?", project, env);
  await exec("DELETE FROM gidx_accepted WHERE project = ? AND env = ?", project, env);
  await exec("DELETE FROM proj_versions WHERE project = ? AND env = ?", project, env);
  return n;
}

export interface PruneDeps {
  exec: RegistryExec;
  project: string;
  env: string;
  worker: string;
  /** The Worker as the Cloudflare API lists it. */
  live(): Promise<LiveWorker>;
  readVersion: ReadVersionDirectory;
  migration(): Promise<MigrationStatus | null>;
  /** The live Worker's whole catalog (`GET /api/_ember/shards?kinds=all`); throws when it cannot be read. */
  liveShards(): Promise<string[]>;
  /** The Cloudflare account's email the CLI is logged in with (best effort; "cli" when unknown). */
  actor(): Promise<string | null>;
  log(line: string): void;
}

export class PruneError extends Error {
  override name = "PruneError";
}

/**
 * `ember shards directory prune --previous-instance --yes` (§7.3, §15 row 5): under the registry lock, confirms a
 * candidate recreation (the recreation check, whose new Worker may hold data) and deletes the D1 rows reported before
 * `instance_at` that the live Worker's catalog does not list (sentinels kept; nothing when that catalog cannot be read,
 * D-68). Recorded in the registry's `audit_log` (`via = role = "cli"`, D1-stamped times,
 * the outcome written after). Resumable: a re-run after a crash finds the recreation confirmed and deletes the rest.
 */
export async function pruneCommand(deps: PruneDeps, o: { yes?: boolean }): Promise<{ deleted: number; confirmed: boolean }> {
  const { exec, project, env, log } = deps;
  const where = `${project}/${env}`;
  if (!o.yes) {
    throw new PruneError(
      `prune --previous-instance deletes ${where}'s registry rows of shards that last reported before the current Worker instance and that the live Worker's catalog does not list (and confirms a recreated Worker, resetting the registry's directory state for it). Re-run with --yes.`,
    );
  }
  // Idempotent, so a re-run takes over the lock a crashed prune left.
  const lock = await DirectoryLock.acquire(exec, project, env, "prune", { rerun: true });
  let audit: number | null = null;
  try {
    const d = await readDirectoryEnv(exec, project, env);
    if (!d) throw new PruneError(`the registry has no environment ${where}`);
    const live = await deps.live();
    if (!live.exists) throw new PruneError(`${deps.worker} does not exist: \`ember deploy\` creates it (and resets the previous Worker's registry state); nothing was deleted`);
    const check = await checkInstance({ exec, project, env, d, live, readVersion: deps.readVersion, migration: () => deps.migration() });
    if (check.kind === "skip") throw new PruneError(`cannot tell whether ${deps.worker} was recreated (${check.reason}); nothing was deleted`);
    if (check.kind === "unrecorded") throw new PruneError(`the registry has no Shard namespace for ${deps.worker}'s instance yet: run \`ember deploy --env ${env}\` once (it records it), then prune again; nothing was deleted`);
    // The rows the live Worker lists are its own, whenever they last reported: kept. Unreadable: nothing is deleted.
    const keep = new Set(
      await deps.liveShards().catch((e: unknown) => {
        throw new PruneError(`the live Worker's shard catalog could not be read (${(e as Error).message}), so its own rows cannot be told from the previous instance's; nothing was deleted`);
      }),
    );
    // The audit row first: no deletion without its trace (the dashboard's rule, contracts.md "Dashboard").
    const actor = (await deps.actor().catch(() => null)) || "cli";
    const [row] = await exec(
      `INSERT INTO audit_log (at, actor, via, role, project, env, shard, action, target, args, outcome) VALUES (${D1_NOW_MS}, ?, 'cli', 'cli', ?, ?, NULL, 'shards.prune_previous_instance', ?, ?, 'started') RETURNING id`,
      actor, project, env, deps.worker, JSON.stringify({ check: check.kind }),
    );
    audit = Number(row?.id);
    if (!Number.isSafeInteger(audit)) throw new PruneError("the audit_log row could not be written; nothing was deleted");
    let confirmed = false;
    if (check.kind === "recreated" || check.kind === "foreign") {
      const id = await confirmRecreation(exec, project, env, d.instanceId);
      // A Worker that carries another instance would read as `foreign` at the next deploy with no namespace recorded: the
      // operator confirmed it is this environment's, so its namespace is recorded and that deploy re-sends the instance
      // (`drift`). A Worker without the secret is left to `undelivered`, which records it once delivered.
      if (live.secrets.includes(INSTANCE_SECRET) && live.shardNs) await recordNamespace(exec, project, env, id, live.shardNs);
      confirmed = true;
      log(`${where}: confirmed the recreation of ${deps.worker}: the registry's directory state was reset and a new instance reserved (\`ember deploy --env ${env}\` delivers it)`);
    }
    const at = (await readDirectoryEnv(exec, project, env))?.instanceAt ?? 0;
    const deleted = at > 0 ? await deletePreviousRows(exec, project, env, at, keep) : 0;
    log(at > 0 ? `${where}: deleted ${deleted} registry row(s) of shards that last reported before ${new Date(at).toISOString()} and that ${deps.worker} does not list` : `${where}: no recreation was ever confirmed (instance_at = 0): nothing to delete`);
    await exec(`UPDATE audit_log SET outcome = 'ok', args = ?, finished_at = ${D1_NOW_MS} WHERE id = ?`, JSON.stringify({ check: check.kind, confirmed, instanceAt: at, deleted }), audit);
    return { deleted, confirmed };
  } catch (e) {
    if (audit !== null) await exec(`UPDATE audit_log SET outcome = 'error', error = ?, finished_at = ${D1_NOW_MS} WHERE id = ?`, String((e as Error).message).slice(0, 500), audit).catch(() => {});
    throw e;
  } finally {
    await lock.release().catch(() => {});
  }
}

export interface SecretsOnlyDeps {
  exec: RegistryExec;
  project: string;
  env: string;
  /** The version serving 100% of traffic (null: a gradual split, or none) and the latest uploaded one. */
  versions(): Promise<{ deployed: string | null; latest: string | null }>;
  /**
   * An `ember deploy` under this lock (`holder`) re-sending the registry's secrets, refused unless its bundle's hash is
   * `bundleHash`, the deployed version's recorded one (K16's fallback), and unless the recreation check says the
   * Worker is the registry's. It never uploads another build than the deployed one.
   */
  deploySecrets(o: { holder: string; bundleHash: string }): Promise<void>;
  log(line: string): void;
}

/**
 * `ember shards directory reregister --secrets-only --yes` (§4.3, V6): under the registry lock, re-uploads the deployed
 * version with the registry's `EMBER_DIR_LAYOUT`, `EMBER_DIR_GEN` and `EMBER_INSTANCE_ID`, deploys it to 100% and
 * verifies it. No bump, no loss. Nothing to resume: a re-run does it again.
 */
export async function secretsOnlyCommand(deps: SecretsOnlyDeps, o: { yes?: boolean }): Promise<void> {
  const { exec, project, env, log } = deps;
  const where = `${project}/${env}`;
  if (!o.yes) {
    throw new Error(
      `reregister --secrets-only re-uploads ${where}'s deployed version with the registry's directory secrets and ${INSTANCE_SECRET}, then deploys it to 100% of traffic: every Durable Object resets and every WebSocket reconnects. Re-run with --yes.`,
    );
  }
  // Idempotent (it deploys the registry's values again), so a re-run takes over the lock a crashed run left.
  const lock = await DirectoryLock.acquire(exec, project, env, "reregister-secrets", { rerun: true });
  try {
    const { deployed, latest } = await deps.versions();
    if (!deployed || deployed !== latest) throw new Error(`${where}: the latest uploaded version is not the one deployed to 100% (a gradual split or a newer upload): deploy, then re-run`);
    // Only the deployed version's own recorded build (K16's fallback): never another build (D-68).
    const [row] = await exec("SELECT bundle_hash FROM deployments WHERE project = ? AND env = ? AND version_id = ? AND bundle_hash IS NOT NULL ORDER BY id DESC LIMIT 1", project, env, deployed);
    if (typeof row?.bundle_hash !== "string") {
      throw new Error(
        `${where}: the deployed version ${deployed} was not uploaded by this CLI (another tool's deploy, or a secret changed by hand), so its code cannot be proven to be a recorded build and nothing was uploaded. Run \`ember deploy --env ${env}\`: it re-sends ${INSTANCE_SECRET} and the directory secrets with your build.`,
      );
    }
    await deps.deploySecrets({ holder: lock.holder, bundleHash: row.bundle_hash });
    log(`${where}: the registry's directory secrets and ${INSTANCE_SECRET} are deployed`);
  } finally {
    await lock.release().catch(() => {});
  }
}
