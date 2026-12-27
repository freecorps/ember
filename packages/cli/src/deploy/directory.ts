// `ember deploy` and the bucketed catalog's registry (#218 slice 4b1′, docs/design/catalog.md §4.1, §9.5; the
// re-plan under D-53, §1.5).
//
// - Every deploy with a registry reads the environment's row first and refuses while a directory operation holds the
//   directory lock (`dir_op`). It takes no lock itself.
// - A deploy of a bucketed environment (`dir_layout = buckets`) re-sends `EMBER_DIR_LAYOUT`, `EMBER_DIR_GEN` and
//   `EMBER_INSTANCE_ID` from the registry in its upload's bindings (V3), so a deploy repairs any drift a deploy by
//   another tool left. It refuses a bundle without bucket support, and refuses `--gradual` when the versions differ in
//   bucket support or their lowest common directory protocol is below `P_FLOOR` (W10), fail closed when a version's
//   capabilities cannot be read. Once the deploy has made code live, the post-deploy verification compares every
//   active version's `capabilities.directory` with the registry and warns on a drift (Y4); it runs even when a later
//   step of the deploy failed.
// - A Worker this deploy creates (strategy `create`, after the W4 reset of a stale registry) starts bucketed and born
//   (#218 slice 8, §9.1 "New environments", K6): before the first upload the deploy reserves the incarnation, records
//   the layout with `dir_born = 1` and inserts the schema's sentinels, so the Script PUT carries `EMBER_DIR_LAYOUT`
//   with `born`. `directory.layout: "global"` keeps the old default; a bundle without bucket support starts `global`
//   with `dir_pending_default = 1`. No registry (`deploy({ registry: false })`) never reaches this file: `global`.

import { randomBytes } from "node:crypto";
import { DIR_P_FLOOR } from "@freecorps/ember-server";
import { apiUrl, checkCredentialUrl } from "../secure-url.ts";
import { D1_NOW_MS, DirectoryLockError, layoutSecret, lockedMessage, readDirectoryEnv, type DirectoryEnv, type RegistryExec } from "../directory-registry.ts";
import { checkInstance, confirmRecreation, INSTANCE_SECRET, instanceHash, recordNamespace, reserveInstance, type LiveWorker } from "../directory-instance.ts";
import type { MigrationStatus } from "../directory.ts";
import { syncRootLosses } from "../directory-losses.ts";
import type { AdminTarget } from "../shards.ts";
import { directoryIntent, envConfig, isDerivedPreview, PREVIEW_BASE, resolveDirectory, type Project, type ResolvedDirectory } from "../config.ts";
import { SENTINEL_KEY } from "../directory-migrate.ts";
import { listed, type CfClient } from "./cf.ts";
import { VERSION_OVERRIDE_HEADER } from "./preflight.ts";
import { directFetch } from "../direct-fetch.ts";

/** The directory as one Worker version reports it (`GET /api/_ember/capabilities` `directory`, catalog §4.1). */
export interface VersionDirectory {
  layout: "global" | "buckets";
  n: number | null;
  protocol: number | null;
  gen: number;
  /** Per-bucket generations (level 30, slice 6a′): `need(b) = max(all, b[b] ?? 0)`; absent from older runtimes. */
  gens?: { all: number; b: Record<string, number> };
  born: boolean;
  instance: string | null;
  /** The version's capabilities carry no `directory` (a runtime below `capabilities-directory`): the defaults above. */
  absent?: true;
}

/** A version's capabilities, pinned to it; null when it could not be read as that version (fail closed). */
export type ReadVersionDirectory = (versionId: string) => Promise<VersionDirectory | { error: string }>;

export { instanceHash };

/** Reads `capabilities.directory` pinned to `versionId` (`cloudflare-workers-version-overrides`). */
export function versionDirectoryReader(o: { worker: string; url: () => Promise<string | null>; adminToken: string | undefined; fetch?: typeof fetch; timeoutMs?: number }): ReadVersionDirectory {
  return async (versionId) => {
    if (!o.adminToken) return { error: "no admin token (EMBER_ADMIN_TOKEN)" };
    // Both go into a header value: a Worker name and a Cloudflare version id never hold anything else.
    if (!/^[A-Za-z0-9_-]+$/.test(o.worker) || !/^[A-Za-z0-9-]+$/.test(versionId)) return { error: "not a Worker name and version id" };
    const base = await o.url().catch(() => null);
    if (!base) return { error: "no deployment URL" };
    try {
      checkCredentialUrl(base);
      const res = await directFetch(o.fetch)(apiUrl(base, "/api/_ember/capabilities"), {
        headers: { authorization: `Bearer ${o.adminToken}`, [VERSION_OVERRIDE_HEADER]: `${o.worker}="${versionId}"` },
        signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
      });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; version?: unknown; directory?: Partial<VersionDirectory> } | null;
      if (!res.ok || !body?.ok) return { error: `HTTP ${res.status}` };
      if (body.version !== versionId) return { error: `answered as version ${String(body.version ?? "(unknown)")}` };
      const d = body.directory;
      // No `directory`: a runtime older than the bucketed catalog (no bucket support, the `global` layout).
      if (!d) return { layout: "global", n: null, protocol: null, gen: 0, born: false, instance: null, absent: true };
      const gens = d.gens && Number.isSafeInteger(d.gens.all) && d.gens.b && typeof d.gens.b === "object" ? { all: d.gens.all, b: Object.fromEntries(Object.entries(d.gens.b).filter(([, g]) => Number.isSafeInteger(g))) } : null;
      return { layout: d.layout === "buckets" ? "buckets" : "global", n: d.n ?? null, protocol: typeof d.protocol === "number" ? d.protocol : null, gen: Number(d.gen ?? 0), ...(gens ? { gens } : {}), born: d.born === true, instance: d.instance ?? null };
    } catch (e) {
      return { error: (e as Error).message };
    }
  };
}

/** Differences between a version's directory and the registry (Y4: layout, n, generation, born, instance; an older runtime's `spread_s` is not compared). */
export function directoryDrift(v: VersionDirectory, d: DirectoryEnv): string[] {
  const b = d.layout === "buckets";
  const want = { layout: d.layout, n: b ? d.n : null, gen: b ? d.gen : 0, born: b && d.born, instance: d.instanceId ? instanceHash(d.instanceId) : null };
  return (Object.keys(want) as Array<keyof typeof want>).filter((k) => v[k] !== want[k]).map((k) => `${k} ${JSON.stringify(v[k])} (registry: ${JSON.stringify(want[k])})`);
}

export interface DirectoryDeployOptions {
  exec: RegistryExec;
  client: CfClient;
  project: string;
  env: string;
  worker: string;
  /** The built bundle's directory protocol; null: no bucket support (a prebuilt bundle without the marker too). */
  bundleProtocol: number | null;
  /** `--gradual` (W10). */
  gradual: boolean;
  readVersion: ReadVersionDirectory;
  log: (line: string) => void;
  /** `ember shards directory migrate`'s deploy: it runs under that lock, held by `holder` (catalog §9.1 step 4). */
  holder?: string;
  /** ember.json's `directory` for this environment: a pending migration is printed, a contradiction refused (W7). */
  want?: ResolvedDirectory;
  /**
   * The Worker as `fetchCurrentState` read it: with it, the instance is reserved and the recreation check runs
   * (catalog §7.3, slice 4b3). Absent: neither (a caller with no Worker state).
   */
  live?: LiveWorker;
  /** `GET /shards/migration` of the deployed Worker (the recreation check's data flags; null on a 404). */
  migration?: () => Promise<MigrationStatus | null>;
  /** The `Shard` namespace id after the upload (a Worker this deploy creates is listed only then). */
  shardNamespace?: () => Promise<string | null>;
  /** `reregister --secrets-only` (§4.3): re-sends the instance and fails closed on anything the check cannot tell. */
  secretsOnly?: boolean;
  /** The deployed Worker's admin endpoints (a bucketed environment's root re-send, BB5); null: none to reach. */
  admin?: () => Promise<AdminTarget | null>;
  /** The schema's shard kinds: a bucketed environment's sentinels, inserted before every upload to it (§7.3, K6). */
  schemaKinds?: readonly string[];
}

/** N of a new bucketed environment (C3, W16). */
export const NEW_ENV_BUCKETS = 32;

/** An environment's D1 catalog at or above this many rows gets the recommendation to migrate (§9.1; output only). */
export const MIGRATE_RECOMMENDATION_ROWS = 1_000_000;

/**
 * The `directory` a deploy of `env` asks (W16). A derived preview (X-m2) takes `environments.preview.directory`, else
 * the layout (and N) the registry records for the deployed `preview` environment, so previews match what it runs, else
 * the top-level `directory`, else the new-environment default. Every other environment: `resolveDirectory`.
 */
export async function deployDirectory(project: Project, env: string, exec: RegistryExec | null): Promise<ResolvedDirectory> {
  const want = resolveDirectory(project, env);
  if (!exec || !isDerivedPreview(project, env) || envConfig(project, env)?.directory?.layout) return want;
  const base = await readDirectoryEnv(exec, project.config.project, PREVIEW_BASE);
  if (!base) return want;
  // A `global` base drops any N the top-level directory carried (Mira on #390): the result never says global with N.
  if (base.layout === "global") {
    const { buckets: _n, ...rest } = want;
    return { ...rest, layout: "global" };
  }
  return { ...want, layout: base.layout, ...(base.n !== null && want.buckets === undefined ? { buckets: base.n } : {}) };
}

/** What `deploy()` does for the directory. */
export interface DirectoryDeploy {
  /** Secrets this upload carries (the instance when it must reach the Worker; a bucketed environment's directory secrets). */
  readonly secrets: Record<string, string>;
  /** The post-deploy verification (bucketed, or `--secrets-only`), once code went live; it never throws, it warns. */
  verify(): Promise<void>;
  /** After the deploy is recorded: the `Shard` namespace the instance went to, when the registry has none (m4). */
  delivered(): Promise<void>;
  /**
   * After the deploy is recorded, on a bucketed environment (#218 slice 5a′): the `dir_deployments` row of the version
   * (the holding period's fallback, §4.4), then the registry's losses and latest ack re-sent to a root that is behind
   * (BB5). `split`: the deploy left the version sharing traffic with another (a gradual split): no anchor row then,
   * since it is not fully live; the next deploy at 100% writes it. It never throws: a failure is a warning, and the
   * next registry writer re-sends.
   */
  recorded(versionId: string | null, o?: { split?: boolean }): Promise<void>;
}

/** A deploy the recreation check refuses (§7.3): nothing was uploaded, and the message names the fix. */
export class RecreationError extends Error {
  override name = "RecreationError";
}

const none: DirectoryDeploy = { secrets: {}, verify: async () => {}, delivered: async () => {}, recorded: async () => {} };

/**
 * Before anything is uploaded: reads the registry row, refuses while the directory lock is held, reserves the instance
 * and runs the recreation check (which may reset the registry's state of a recreated Worker, or refuse), and on a
 * bucketed environment applies the bucket-support and `--gradual` refusals and returns the secrets to re-send.
 */
export async function openDirectoryDeploy(o: DirectoryDeployOptions): Promise<DirectoryDeploy> {
  let d = await readDirectoryEnv(o.exec, o.project, o.env);
  // No row (`deploy()` claims it first, so only a row removed meanwhile): no directory state, nothing to re-send.
  if (!d) return none;
  if (o.holder !== undefined && d.op !== o.holder) throw new DirectoryLockError(`${o.project}/${o.env}: the directory lock is no longer this migration's (${d.op ?? "free"}); nothing was uploaded`);
  if (d.op !== null && d.op !== o.holder) throw new DirectoryLockError(lockedMessage(o.project, o.env, d));
  const inst = o.live ? await instanceStep(o, d, o.live) : null;
  if (inst?.reread) d = (await readDirectoryEnv(o.exec, o.project, o.env)) ?? d;
  if (o.live?.exists === false && o.holder === undefined) d = await bornStep(o, d);
  const note = o.want ? directoryIntent(o.want, d, o.env, "Set ember.json's directory to match the environment (`ember shards directory status`).") : null;
  if (note) o.log(`  ${note}`);
  else if (d.layout === "global" && d.pendingDefault) o.log(`  pending migration: run \`ember shards directory migrate --env ${o.env} --yes\` (this environment was created global because its first bundle had no bucket support)`);
  if (d.layout === "global" && o.live?.exists && o.holder === undefined) await recommendMigrate(o);
  const secrets: Record<string, string> = inst?.send ? { [INSTANCE_SECRET]: inst.send } : {};
  const delivered = async () => {
    if (!inst?.record) return;
    const ns = o.live?.exists ? o.live.shardNs : await o.shardNamespace?.();
    if (ns) await recordNamespace(o.exec, o.project, o.env, inst.record, ns);
  };
  const verify = () =>
    verifyDirectory(o).then(
      () => undefined,
      (e: unknown) => o.log(`  warning: the post-deploy verification could not run (${(e as Error).message}); the deploy itself is done`),
    );
  if (d.layout !== "buckets") return { secrets, verify: o.secretsOnly ? verify : async () => {}, delivered, recorded: none.recorded };
  await checkBucketSupport(o);
  // The schema's sentinels, on every deploy to a bucketed environment before the upload (§7.3): idempotent, so a deploy
  // that died between the reservation and the sentinels, one that adopted a concurrent deploy's reservation, and a kind
  // added since birth or since the migration are all covered before this bundle ships (Gitar and Mira on #390). The
  // registry says `buckets` only once a birth reserved it or a migration's `start` succeeded, so no sentinel is written
  // before the catalog diverged from D1.
  await insertSentinels(o);
  const layout = layoutSecret(d);
  if (!layout) throw new Error(`${o.project}/${o.env}: the registry's bucketed layout is incomplete (dir_buckets or dir_incarnation is NULL); re-run the directory operation that left it so`);
  // A generation with no `bump:<g>` loss in this incarnation (a `reregister` that never recorded it, its lock broken
  // since): shipping it would re-register shards for g while nothing marks the directory lossy (review A M2). Refused.
  if (d.gen > 0 && !(await o.exec("SELECT 1 AS x FROM dir_losses WHERE project = ? AND env = ? AND incarnation = ? AND cause = ?", o.project, o.env, d.incarnation, `bump:${d.gen}`)).length) {
    throw new Error(`${o.project}/${o.env}: the registry's directory generation ${d.gen} has no recorded loss bump:${d.gen}; nothing was uploaded. Re-run \`ember shards directory reregister --env ${o.env} --yes\` to finish the bump`);
  }
  secrets.EMBER_DIR_LAYOUT = layout;
  if (d.genMap !== null) secrets.EMBER_DIR_GEN = d.genMap;
  if (d.instanceId !== null) secrets[INSTANCE_SECRET] = d.instanceId;
  o.log(`  directory: re-sending EMBER_DIR_LAYOUT (${layout})${d.genMap !== null ? ", EMBER_DIR_GEN" : ""}${d.instanceId !== null ? ", EMBER_INSTANCE_ID" : ""} from the registry`);
  const incarnation = d.incarnation!;
  const recorded = async (versionId: string | null, r: { split?: boolean } = {}) => {
    // Two independent steps, each reporting its own failure (Mira on #365): a failed anchor row never skips BB5's re-send.
    // Only a version fully live is an anchor: a split (the previous version still serves) writes no row, whatever
    // `--gradual` asked (review A on #365, m4; Gitar on #365: `--gradual` that ends at 100% still writes it).
    if (versionId && r.split !== true) {
      try {
        await o.exec(`INSERT INTO dir_deployments (project, env, incarnation, version_id, at) VALUES (?, ?, ?, ?, ${D1_NOW_MS}) ON CONFLICT DO NOTHING`, o.project, o.env, incarnation, versionId);
      } catch (e) {
        o.log(`  warning: the version's dir_deployments row was not recorded (${(e as Error).message}); a loss's holding period reads the deployments history, else the next deploy's row`);
      }
    }
    try {
      const admin = await o.admin?.();
      if (admin) await syncRootLosses({ exec: o.exec, project: o.project, env: o.env, incarnation, admin, log: o.log });
    } catch (e) {
      o.log(`  warning: the directory root's loss re-send did not complete (${(e as Error).message}); the next deploy or \`ember shards directory ack-loss\` re-sends`);
    }
  };
  return { secrets, verify, delivered, recorded };
}

/**
 * A new environment's layout (§9.1 "New environments", K6), before its first upload: only a registry row with no
 * directory state (a stale one was reset by the W4 step just before). The incarnation is reserved by compare-and-set
 * together with the layout and `dir_born = 1`, so of two concurrent first deploys one wins and the other adopts its
 * record. The schema's sentinels (§7.3) follow in `openDirectoryDeploy`, as on every deploy to a bucketed environment, so
 * an older CLI fails closed from the first upload on. A bundle without
 * bucket support starts `global` with `dir_pending_default = 1` (never half bucketed: no layout, no sentinel).
 */
async function bornStep(o: DirectoryDeployOptions, d: DirectoryEnv): Promise<DirectoryEnv> {
  if (d.layout !== "global" || d.incarnation !== null) return d;
  const want = o.want ?? { paidPlan: false };
  if (want.layout === "global") {
    o.log("  directory: a new environment on the global layout (ember.json directory.layout)");
    return d;
  }
  const n = want.buckets ?? NEW_ENV_BUCKETS;
  // W18: the plan cannot be read with the CLI's token (R18), so N > 32 needs ember.json's confirmation.
  if (n > NEW_ENV_BUCKETS && !want.paidPlan) throw new Error(`${o.project}/${o.env}: directory.buckets = ${n} needs a Paid Workers plan: set directory.paidPlan: true in ember.json, or leave directory.buckets at ${NEW_ENV_BUCKETS}; nothing was uploaded`);
  if (o.bundleProtocol === null) {
    await o.exec("UPDATE environments SET dir_pending_default = 1 WHERE project = ? AND env = ? AND dir_incarnation IS NULL", o.project, o.env);
    o.log(`  directory: this bundle's @freecorps/ember-runtime has no bucket support, so the new environment starts on the global layout; upgrade it, then run \`ember shards directory migrate --env ${o.env} --yes\``);
    return { ...d, pendingDefault: true };
  }
  const incarnation = `i${randomBytes(10).toString("hex")}`;
  await o.exec(
    "UPDATE environments SET dir_layout = 'buckets', dir_buckets = ?, dir_incarnation = ?, dir_born = 1, dir_pending_default = 0 WHERE project = ? AND env = ? AND dir_incarnation IS NULL AND dir_layout IS NULL AND dir_op IS NULL",
    n, incarnation, o.project, o.env,
  );
  const now = await readDirectoryEnv(o.exec, o.project, o.env);
  if (now?.layout !== "buckets" || !now.born || now.incarnation === null) {
    // Missed, and no concurrent reservation to adopt. A lock taken meanwhile is retryable; anything else is a directory
    // state no ember CLI writes (`dir_layout` is NULL or 'buckets' only): a re-run would miss the same way, so it fails
    // closed and names what the row holds (Mira on #390).
    if (now?.op) throw new DirectoryLockError(lockedMessage(o.project, o.env, now));
    const [raw] = await o.exec("SELECT dir_layout, dir_incarnation, dir_born FROM environments WHERE project = ? AND env = ?", o.project, o.env);
    const shown = raw ? `dir_layout = ${JSON.stringify(raw.dir_layout ?? null)}, dir_incarnation = ${JSON.stringify(raw.dir_incarnation ?? null)}, dir_born = ${String(raw.dir_born ?? 0)}` : "no environment row";
    throw new Error(`${o.project}/${o.env}: the new environment's layout could not be reserved: the registry holds a directory state no ember CLI writes (${shown}); nothing was uploaded, and a re-run would stop here again. Inspect it with \`ember shards directory status --env ${o.env}\``);
  }
  o.log(`  directory: a new environment, born bucketed (N = ${now.n}, incarnation ${now.incarnation}${now.incarnation === incarnation ? "" : ", reserved by a concurrent deploy"})`);
  return now;
}

/** The schema's per-kind sentinels (§7.3): `INSERT … ON CONFLICT DO NOTHING`, so a re-run writes nothing new. */
async function insertSentinels(o: DirectoryDeployOptions): Promise<void> {
  for (const k of [...new Set(o.schemaKinds ?? [])].sort()) {
    await o.exec("INSERT INTO shards (project, env, shard, kind, key, reported_at) VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT (project, env, shard) DO NOTHING", o.project, o.env, `${k}:${SENTINEL_KEY}`, k, SENTINEL_KEY);
  }
}

/** §9.1: a `global` environment whose D1 catalog lists ≥ 1M shards is told to migrate (one line, output only). */
async function recommendMigrate(o: DirectoryDeployOptions): Promise<void> {
  const rows = await o.exec("SELECT 1 AS x FROM shards WHERE project = ? AND env = ? LIMIT 1 OFFSET ?", o.project, o.env, MIGRATE_RECOMMENDATION_ROWS - 1).catch(() => []);
  if (rows.length) o.log(`  recommendation: this environment's registry lists 1M shards or more on the global layout; plan \`ember shards directory migrate --env ${o.env} --yes\` (a short registration pause, docs/design/catalog.md §9.1)`);
}

/**
 * The instance and the recreation check of one deploy (§7.3). `send`: the instance this upload carries; `record`: the
 * instance whose namespace is recorded once the deploy is done; `reread`: the registry row was reset.
 */
async function instanceStep(o: DirectoryDeployOptions, d: DirectoryEnv, live: LiveWorker): Promise<{ send?: string; record?: string; reread?: true }> {
  const { exec, project, env, worker } = o;
  const check = await checkInstance({ exec, project, env, d, live, readVersion: o.readVersion, migration: o.migration ?? (async () => null) });
  const fix = { prune: `\`ember shards directory prune --previous-instance --env ${env} --yes\`` };
  // A directory operation's own deploy (`migrate`, `--secrets-only`) never confirms a recreation: that would reset the
  // state the operation runs on, under its lock.
  if (o.holder !== undefined && (check.kind === "stale" || check.kind === "recreated")) {
    throw new RecreationError(`${worker} ${check.kind === "stale" ? "does not exist" : "was recreated"}: a directory operation's deploy never confirms that; nothing was uploaded. Release the operation, then run \`ember deploy --env ${env}\`${check.kind === "recreated" ? ` or ${fix.prune}` : ""}.`);
  }
  switch (check.kind) {
    case "reserve": {
      const id = await reserveInstance(exec, project, env, { fresh: !live.exists });
      o.log(`  instance: ${INSTANCE_SECRET} reserved in the registry and sent with this upload`);
      return { send: id, record: id };
    }
    case "stale": {
      const id = await confirmRecreation(exec, project, env, d.instanceId, { dropSentinels: true });
      // A reservation of this CLI's own first deploy whose upload never happened (born, no namespace recorded) is not a
      // deleted Worker (review A on #390, N5).
      if (d.born && d.shardNsId === null) o.log(`  note: a previous first deploy of ${worker} reserved its layout but never uploaded: that reservation was reset and a new instance reserved`);
      else o.log(`  warning: the registry held the state of a previous ${worker} (deleted outside this CLI, or by an older one): its directory state was reset and a new instance reserved; shards it reported are hidden from \`--all\` commands (${fix.prune} deletes their rows)`);
      return { send: id, record: id, reread: true };
    }
    case "ok":
      if (d.shardNsId === null && live.shardNs) await recordNamespace(exec, project, env, d.instanceId!, live.shardNs);
      return o.secretsOnly ? { send: d.instanceId! } : {};
    case "undelivered":
      o.log(`  instance: sending ${INSTANCE_SECRET} from the registry (reserved, not yet on ${worker})`);
      return { send: d.instanceId!, record: d.instanceId! };
    case "unrecorded":
      if (live.shardNs) await recordNamespace(exec, project, env, d.instanceId!, live.shardNs);
      if (o.secretsOnly) throw new RecreationError(`${worker} holds ${INSTANCE_SECRET} but its deployed version reports none, and the registry had no Shard namespace to tell whether the Worker was recreated; it is recorded now: re-run to repair it; nothing was uploaded`);
      o.log(`  note: recreation check unresolved: ${worker} holds ${INSTANCE_SECRET} but its deployed version reports none, and the registry had no Shard namespace yet (recorded now; the next deploy decides)`);
      return {};
    case "skip":
      if (o.secretsOnly) throw new RecreationError(`cannot tell whether ${worker} was recreated (${check.reason}); nothing was uploaded`);
      o.log(`  note: recreation check skipped: ${check.reason}`);
      return {};
    case "removed":
      // The same Worker (its namespace is the registry's) whose secret was removed by hand: re-sent (D-68).
      if (!o.secretsOnly) o.log(`  warning: ${worker} has no ${INSTANCE_SECRET}, and its Shard namespace is the registry's (the secret was removed by hand, the Worker was not recreated); this upload re-sends the registry's`);
      return { send: d.instanceId! };
    case "foreign":
      throw new RecreationError(
        `${worker} ${check.why}, and the registry recorded no Shard namespace to tell whether the Worker was recreated. Nothing was uploaded. If it was recreated, run ${fix.prune}: it confirms the recreation (resetting the registry's directory state for the new Worker) and deletes the previous instance's registry rows; then deploy again.`,
      );
    case "drift":
      // The same Worker (its namespace is the registry's) still holding the secret: a deployed version reports another
      // instance. The registry's value goes up with this upload, as every other directory secret's drift is repaired.
      if (!o.secretsOnly) o.log(`  warning: a deployed version of ${worker} reports another ${INSTANCE_SECRET} than the registry's (a rollback, another tool's deploy, or a value changed by hand); this upload re-sends the registry's`);
      return { send: d.instanceId! };
    case "recreated":
      if (check.data || o.secretsOnly) {
        throw new RecreationError(
          `${worker} was recreated (its Shard namespace ${live.shardNs} is not the registry's ${d.shardNsId})${check.data ? " and the new Worker already holds data" : ""}. Nothing was uploaded. Run ${fix.prune}: it confirms the recreation (resetting the registry's directory state for the new Worker) and deletes the previous instance's registry rows; then deploy again.`,
        );
      }
      {
        const id = await confirmRecreation(exec, project, env, d.instanceId);
        o.log(`  warning: ${worker} was recreated (a new, empty Worker): the registry's directory state was reset and a new instance reserved; shards the previous Worker reported are hidden from \`--all\` commands (${fix.prune} deletes their rows)`);
        return { send: id, record: id, reread: true };
      }
  }
}

/** §9.5: a bundle without bucket support is refused on a bucketed environment; the W10 `--gradual` rule. */
async function checkBucketSupport(o: DirectoryDeployOptions): Promise<void> {
  if (o.bundleProtocol === null) throw new Error(`${o.project}/${o.env} is bucketed, and this bundle's @freecorps/ember-runtime has no bucket support. Upgrade it: a bucketed environment never runs a runtime without bucket support.`);
  // A Worker this deploy creates has no active version: its first deploy goes to 100% whatever `--gradual` asked.
  if (!o.gradual || o.live?.exists === false) return;
  const active = await activeDeployment(o.client, o.worker).catch((e: unknown) => {
    throw new Error(`--gradual on a bucketed environment: the active versions could not be read (${(e as Error).message}); deploy without --gradual, or retry`);
  });
  const protocols: Array<number | null> = [o.bundleProtocol];
  for (const { version_id: v } of active) {
    const r = await o.readVersion(v);
    if ("error" in r) throw new Error(`--gradual on a bucketed environment: the capabilities of active version ${v} could not be read (${r.error}), so its bucket support is unknown; deploy without --gradual, or retry once it answers`);
    protocols.push(r.protocol);
  }
  if (protocols.some((p) => p === null)) throw new Error("--gradual on a bucketed environment: the active and new versions differ in bucket support; deploy without --gradual (a Durable Object runs one version for the whole split)");
  const common = Math.min(...(protocols as number[]));
  if (common < DIR_P_FLOOR) throw new Error(`--gradual on a bucketed environment: the lowest common directory protocol, ${common}, is below ${DIR_P_FLOOR}; deploy without --gradual`);
}

/**
 * The post-deploy verification (Y4): every active version's pinned `capabilities.directory` against the registry. A
 * drift (a deploy by another tool, a secret deleted by hand) is a warning naming it; the next `ember deploy` re-sends
 * the secrets. An unreadable version is a warning too.
 */
export async function verifyDirectory(o: Pick<DirectoryDeployOptions, "exec" | "client" | "project" | "env" | "worker" | "readVersion" | "log">): Promise<string[]> {
  const d = await readDirectoryEnv(o.exec, o.project, o.env);
  if (!d) return [];
  const warnings: string[] = [];
  for (const v of await activeDeployment(o.client, o.worker)) {
    const r = await o.readVersion(v.version_id);
    if ("error" in r) warnings.push(`version ${v.version_id}: its directory could not be read (${r.error}); it was not verified`);
    else if (r.protocol === null && d.layout === "buckets") {
      // A runtime without bucket support (another tool's deploy): no secret can repair it, only a deploy that replaces it.
      warnings.push(`version ${v.version_id} has no bucket support (deployed by another tool); the next \`ember deploy\` replaces it`);
    } else {
      const drift = directoryDrift(r, d);
      if (drift.length) warnings.push(`version ${v.version_id} drifts from the registry: ${drift.join(", ")}; the next \`ember deploy\` re-sends the directory secrets`);
    }
  }
  for (const w of warnings) o.log(`  warning: post-deploy verification: ${w}`);
  return warnings;
}

async function activeDeployment(client: CfClient, worker: string): Promise<Array<{ version_id: string; percentage: number }>> {
  const d = await client.call<{ deployments?: Array<{ versions: Array<{ version_id: string; percentage: number }> }> }>("GET", `/workers/scripts/${worker}/deployments`);
  return listed(d?.deployments, `GET /workers/scripts/${worker}/deployments`)[0]?.versions ?? [];
}
