// The bucketed catalog's registry schema and its directory lock (#218 slice 4b1′, docs/design/catalog.md §7.4; the
// re-plan under D-53, §1.5). Every new registry time is milliseconds stamped by D1 (`D1_NOW_MS`, W2), never a CLI
// host's clock.
//
// The lock: `environments.dir_op` (`<operation>:<nonce>`, NULL when free) and `dir_op_at` (D1 ms). A directory
// operation (`migrate`, `reregister`, `ack-loss`; `prune` and `reregister-secrets` since slice 4b3) takes it with a compare-and-set on `dir_op IS NULL`; it has no expiry
// and no fence, and the runtime never reads it. `ember deploy` refuses while it is held. Existing environments change
// layout only through a planned, verified migration step (D-53), so no lease or fencing guards a live cutover.

import { randomUUID } from "node:crypto";

/** D1's clock in ms (catalog §4.1, W2), as every statement that stamps a new registry time writes it. */
export const D1_NOW_MS = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

type Row = Record<string, unknown>;
/** The registry's statement runner (`D1Registry.exec`). */
export type RegistryExec = (sql: string, ...params: unknown[]) => Promise<Row[]>;
/** Statements in one D1 batch (`D1Registry.batch`): one transaction, all or none; the rows of each, in order. */
export type RegistryBatch = (stmts: ReadonlyArray<{ sql: string; params: unknown[] }>) => Promise<Row[][]>;

/** The catalog's registry tables (§7.4); their columns are `NOT NULL` except `dir_losses.gen` and `.deployed_at`. */
export const DIRECTORY_TABLES_DDL: string[] = [
  "CREATE TABLE IF NOT EXISTS dir_losses (project TEXT NOT NULL, env TEXT NOT NULL, incarnation TEXT NOT NULL, loss INTEGER NOT NULL, cause TEXT NOT NULL, kind TEXT NOT NULL, scope TEXT NOT NULL, gen INTEGER, at INTEGER NOT NULL, deployed_at INTEGER, ack_fast INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (project, env, incarnation, loss), UNIQUE (project, env, incarnation, cause))",
  "CREATE TABLE IF NOT EXISTS dir_deployments (project TEXT NOT NULL, env TEXT NOT NULL, incarnation TEXT NOT NULL, version_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (project, env, incarnation, at, version_id))",
  "CREATE TABLE IF NOT EXISTS shard_buckets (project TEXT NOT NULL, env TEXT NOT NULL, incarnation TEXT NOT NULL, bucket INTEGER NOT NULL, stats TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (project, env, incarnation, bucket))",
];

/**
 * Every new column of `environments` and `deployments` (§7.4), added with one `ALTER TABLE … ADD COLUMN` each. The NULL
 * audit (m8): the counters and flags are `NOT NULL DEFAULT 0` (existing rows read 0, never NULL); every other column's
 * NULL has one meaning, applied by `readDirectoryEnv` (and the same meaning when an older registry lacks the column).
 */
export const DIRECTORY_COLUMNS: ReadonlyArray<readonly [table: "environments" | "deployments", column: string, decl: string, nullMeans: string]> = [
  ["environments", "dir_gen", "INTEGER NOT NULL DEFAULT 0", "never NULL: generation 0"],
  ["environments", "dir_loss_since", "INTEGER NOT NULL DEFAULT 0", "never NULL: 0 = no loss"],
  ["environments", "dir_loss_acked", "INTEGER NOT NULL DEFAULT 0", "never NULL: 0 = no loss acknowledged"],
  ["environments", "dir_born", "INTEGER NOT NULL DEFAULT 0", "never NULL: 0 = not born bucketed"],
  ["environments", "dir_pending_default", "INTEGER NOT NULL DEFAULT 0", "never NULL: 0 = no pending default (slice 8's K6 fallback)"],
  ["environments", "dir_layout", "TEXT", "the environment never left global"],
  ["environments", "dir_buckets", "INTEGER", "not yet reserved (the CAS targets IS NULL)"],
  ["environments", "dir_incarnation", "TEXT", "not yet reserved (the CAS targets IS NULL)"],
  ["environments", "dir_gen_map", "TEXT", "no bump: EMBER_DIR_GEN absent, generation 0 for every bucket"],
  ["environments", "dir_op", "TEXT", "the directory lock is free"],
  ["environments", "dir_op_at", "INTEGER", "the directory lock is free"],
  // The lock of a deploy's last step (deploy-lease.ts, #248): it ends by itself.
  ["environments", "deploy_op", "TEXT", "the deploy lock is free"],
  ["environments", "deploy_op_at", "INTEGER", "the deploy lock is free"],
  ["environments", "deploy_op_until", "INTEGER", "the deploy lock is free"],
  ["environments", "dir_migrate", "TEXT", "never migrated (JSON: bookmark, cursor, quarantined, paused_at, opened_at, counts and sums)"],
  ["environments", "instance_id", "TEXT", "no instance reserved (the CAS targets IS NULL)"],
  ["environments", "instance_at", "INTEGER NOT NULL DEFAULT 0", "never NULL: 0 = no recreation confirmed"],
  ["environments", "root_do_id", "TEXT", "not recorded yet: unknown, never different"],
  ["environments", "shard_ns_id", "TEXT", "not recorded yet: unknown, never different"],
  ["environments", "worker_created_at", "INTEGER", "not read (warning only)"],
  ["deployments", "bundle_hash", "TEXT", "not recorded (an upload by another tool)"],
  // `.replicated()` tables' layout (#220 slice 3, deploy/replicas.ts, replicas-migrate.ts; D-73).
  ["environments", "rep_layout", "TEXT", "push: the environment never committed the pull layout"],
  ["environments", "rep_migrate", "TEXT", "never migrated (JSON: ember replicas migrate's steps, bookmark, pause, verify)"],
  ["deployments", "replicated", "INTEGER", "not recorded (an older CLI): unknown whether the deploy had .replicated() tables"],
];

/**
 * The registry schema migration (§7.4, K9), run when the CLI opens the registry: the new tables (unless the caller
 * already sent `DIRECTORY_TABLES_DDL` with its own DDL batch, `tables: false`), then each missing column. The existing
 * columns of both tables are read in one statement, so a registry already migrated costs one read; an `ADD COLUMN`
 * that loses a race with another CLI ("duplicate column name") is the same outcome. Additive: older CLIs ignore
 * unknown columns.
 */
export async function migrateDirectoryRegistry(exec: RegistryExec, o: { tables?: boolean } = {}): Promise<string[]> {
  if (o.tables !== false) for (const ddl of DIRECTORY_TABLES_DDL) await exec(ddl);
  const have = new Set(
    (await exec("SELECT 'environments' AS t, name FROM pragma_table_info('environments') UNION ALL SELECT 'deployments' AS t, name FROM pragma_table_info('deployments')")).map((r) => `${String(r.t)}.${String(r.name)}`),
  );
  const added: string[] = [];
  for (const [t, column, decl] of DIRECTORY_COLUMNS) {
    if (have.has(`${t}.${column}`)) continue;
    try {
      await exec(`ALTER TABLE ${t} ADD COLUMN ${column} ${decl}`);
      added.push(`${t}.${column}`);
    } catch (e) {
      if (!/duplicate column name/i.test((e as Error).message)) throw e;
    }
  }
  return added;
}

/** An environment's directory facts as the registry holds them, every NULL read as its meaning (§7.4, m8). */
export interface DirectoryEnv {
  layout: "global" | "buckets";
  n: number | null;
  incarnation: string | null;
  born: boolean;
  /** Created `global` because its first bundle had no bucket support (K6's fallback): later deploys print the pending migration. */
  pendingDefault: boolean;
  gen: number;
  /** `EMBER_DIR_GEN`'s value, null without a bump (the secret is then absent). */
  genMap: string | null;
  /** The directory lock's holder (`<operation>:<nonce>`), null when free. */
  op: string | null;
  /** D1 ms when the lock was taken; null when free. */
  opAt: number | null;
  instanceId: string | null;
  /** D1 ms of the last confirmed recreation (readers ignore D1 rows reported before it); 0 = none. */
  instanceAt: number;
  /** The directory root's `dir_do_id` as recorded; null = not recorded yet (unknown, never "different"). */
  rootDoId: string | null;
  /** The `Shard` class's Durable Object namespace id the instance was delivered to; null = not recorded yet. */
  shardNsId: string | null;
}

const int = (v: unknown, fallback: number) => (v === null || v === undefined ? fallback : Number(v));
const text = (v: unknown) => (v === null || v === undefined ? null : String(v));

/**
 * Reads the environment's row. A missing column (an older registry read without the migration, e.g. a dry run) is
 * its NULL meaning, a missing `NOT NULL DEFAULT 0` column 0. Null: no such environment.
 */
export async function readDirectoryEnv(exec: RegistryExec, project: string, env: string): Promise<DirectoryEnv | null> {
  const [r] = await exec("SELECT * FROM environments WHERE project = ? AND env = ?", project, env);
  if (!r) return null;
  return {
    layout: r.dir_layout === "buckets" ? "buckets" : "global",
    n: r.dir_buckets === null || r.dir_buckets === undefined ? null : Number(r.dir_buckets),
    incarnation: text(r.dir_incarnation),
    born: int(r.dir_born, 0) === 1,
    pendingDefault: int(r.dir_pending_default, 0) === 1,
    gen: int(r.dir_gen, 0),
    genMap: text(r.dir_gen_map),
    op: text(r.dir_op),
    opAt: r.dir_op_at === null || r.dir_op_at === undefined ? null : Number(r.dir_op_at),
    instanceId: text(r.instance_id),
    instanceAt: int(r.instance_at, 0),
    rootDoId: text(r.root_do_id),
    shardNsId: text(r.shard_ns_id),
  };
}

/**
 * `EMBER_DIR_LAYOUT` from the registry (§4.1), `buckets:<n>:<incarnation>[:born]`: null when the record is incomplete.
 * No spread field since #218 slice R (the runtime's `parseDirLayout` still reads past one an older CLI wrote).
 */
export function layoutSecret(d: Pick<DirectoryEnv, "layout" | "n" | "incarnation" | "born">): string | null {
  if (d.layout !== "buckets" || d.n === null || d.incarnation === null) return null;
  return `buckets:${d.n}:${d.incarnation}${d.born ? ":born" : ""}`;
}

export class DirectoryLockError extends Error {
  override name = "DirectoryLockError";
}

/** The refusal of a command that finds the lock held (`ember deploy`, or a second directory operation). */
export function lockedMessage(project: string, env: string, d: Pick<DirectoryEnv, "op" | "opAt">): string {
  const what = d.op?.split(":")[0] || "a directory operation";
  const since = d.opAt !== null ? ` since ${new Date(d.opAt).toISOString()}` : "";
  return `${project}/${env}: ${what} holds the directory lock${since}. Retry once it is done (a crashed operation is resumed by re-running it, or its lock is broken with its --unlock).`;
}

/** A held directory lock (re-plan §1.1 step 1): no expiry, no fence; released explicitly. */
export class DirectoryLock {
  private readonly exec: RegistryExec;
  readonly project: string;
  readonly env: string;
  /** `<operation>:<nonce>`, the value of `dir_op` while held. */
  readonly holder: string;

  private constructor(exec: RegistryExec, project: string, env: string, holder: string) {
    this.exec = exec;
    this.project = project;
    this.env = env;
    this.holder = holder;
  }

  /**
   * Takes the lock with a compare-and-set on `dir_op IS NULL`. When the `UPDATE` returns no row, `dir_op` equal to this
   * attempt's own value means the statement committed and only its answer was lost (the client re-sent it): the lock is
   * this attempt's. Otherwise it is held by another operation (`DirectoryLockError`), unless `rerun` and it is held by
   * an earlier run of the same idempotent operation (one that crashed before releasing it): this run takes it over with
   * a compare-and-set from that holder to its own (`prune --previous-instance`, `reregister --secrets-only`, #218 slice
   * 4b3). The earlier run's release then changes nothing, its deploy is refused (`openDirectoryDeploy` checks the
   * holder), and of two concurrent re-runs one wins. No age is checked: that would be a lease (D-53). While a deploy holds
   * its own lock for its last step (deploy-lease.ts), no directory operation starts.
   */
  static async acquire(exec: RegistryExec, project: string, env: string, operation: string, o: { rerun?: boolean } = {}): Promise<DirectoryLock> {
    if (!/^[a-z][a-z-]*$/.test(operation)) throw new Error(`internal: bad directory operation name ${JSON.stringify(operation)}`);
    const holder = `${operation}:${randomUUID()}`;
    const [r] = await exec(`UPDATE environments SET dir_op = ?, dir_op_at = ${D1_NOW_MS} WHERE project = ? AND env = ? AND dir_op IS NULL AND (deploy_op IS NULL OR deploy_op_until <= ${D1_NOW_MS}) RETURNING 1 AS ok`, holder, project, env);
    if (r) return new DirectoryLock(exec, project, env, holder);
    const d = await readDirectoryEnv(exec, project, env);
    if (!d) throw new DirectoryLockError(`the registry has no environment ${project}/${env}`);
    if (d.op === holder) return new DirectoryLock(exec, project, env, holder);
    if (d.op === null) throw new DirectoryLockError(`${project}/${env}: a deploy holds the deploy lock for its last step (or another directory operation ended just now); retry in a few minutes`);
    if (o.rerun && d.op?.startsWith(`${operation}:`)) {
      const [took] = await exec(`UPDATE environments SET dir_op = ?, dir_op_at = ${D1_NOW_MS} WHERE project = ? AND env = ? AND dir_op = ? RETURNING 1 AS ok`, holder, project, env, d.op);
      if (took) return new DirectoryLock(exec, project, env, holder);
      const again = await readDirectoryEnv(exec, project, env);
      // The swap committed and only its answer was lost.
      if (again?.op === holder) return new DirectoryLock(exec, project, env, holder);
      throw new DirectoryLockError(lockedMessage(project, env, again ?? d));
    }
    throw new DirectoryLockError(lockedMessage(project, env, d));
  }

  /**
   * Resumes a lock this operation recorded as its own (`ember shards directory migrate`, §9.1: "a re-run by the lock
   * holder resumes"): null unless `dir_op` still equals `holder`.
   */
  static async resume(exec: RegistryExec, project: string, env: string, holder: string): Promise<DirectoryLock | null> {
    const d = await readDirectoryEnv(exec, project, env);
    return d?.op === holder ? new DirectoryLock(exec, project, env, holder) : null;
  }

  /** Frees the lock if it is still this holder's (false: it was broken meanwhile). */
  async release(): Promise<boolean> {
    const r = await this.exec("UPDATE environments SET dir_op = NULL, dir_op_at = NULL WHERE project = ? AND env = ? AND dir_op = ? RETURNING 1 AS ok", this.project, this.env, this.holder);
    return r.length > 0;
  }
}
