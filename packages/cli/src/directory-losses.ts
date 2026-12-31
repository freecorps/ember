// The bucketed catalog's losses (#218 slice 5a′, docs/design/catalog.md §4.4, §4.3 m10/CR3, §4.5 M3/Y5, §15 rows 4
// and 8): the registry's loss allocator (V9, seeded), `ember shards directory ack-loss <L>`, the re-send of the
// registry's losses and latest ack to the directory root (BB5), and the archive scrub's directory refusals.
//
// - One allocator per environment: the registry when it is bound (the CLI always has it), else the root. Each loss has
//   a unique `cause`, so a re-run never allocates a second number. The CLI's D1 API runs one statement per call, so
//   the note's atomic batch is three idempotent statements (as `migrate`'s `flip:` loss, 4b2-6): the row first, with a
//   number above every counter, recorded row and the root's seed, then `dir_loss_since` raised to it. A crash between
//   them leaves a row above the counter: every reader here takes the counter as `MAX(dir_loss_since, MAX(loss))`, and
//   `ack-loss` repairs the counter under its lock before its compare-and-set.
// - `ack-loss <L>` holds the registry lock (m1), checks every unacknowledged loss up to L on every active version
//   (pinned capabilities), the holding period, the shed rule and the conservative-loss rule (§4.4), writes the loss's
//   `ack_fast`, then the compare-and-set that names the loss (`dir_loss_acked = L WHERE dir_loss_since = L`), and
//   always re-sends the registry's latest ack to the root, with the stored flag (BB5). A loss is never acknowledged
//   silently: every refusal names what is missing. No fence, lease or freeze (D-53).

import { D1_NOW_MS, DirectoryLock, readDirectoryEnv, type DirectoryEnv, type RegistryExec } from "./directory-registry.ts";
import { DirectoryMismatchError, directoryStatus, OCCUPANCY_CHECK_FEATURE, occupancyCheck, type MigrationStatus } from "./directory.ts";
import { listed, type CfCallOptions, type CfClient } from "./deploy/cf.ts";
import type { VersionDirectory } from "./deploy/directory.ts";
import { adminRequest, type AdminTarget } from "./shards.ts";

/** A loss (catalog §4.4) as the registry and the root hold it. */
export interface LossRow {
  loss: number;
  cause: string;
  kind: "legacy" | "bump";
  /** `all`, or ascending bucket numbers, comma-separated. */
  scope: string;
  gen: number | null;
  /** D1 ms (the registry's), or the root's clock for a root-allocated loss. */
  at: number;
  deployedAt: number | null;
  ackFast: boolean;
  /**
   * A root-reset loss's state as the root reports it (slice 6b′ adds them): the occupancy rebuild finished, whether the
   * loss is conservative (M3), and its refinement (Y5). Absent: unknown (the rebuild is then not known to be finished).
   */
  rebuilt?: boolean;
  conservative?: boolean;
  refined?: "new" | "reset" | null;
}

/** Loss counters and rows; the directory is lossy while `since > acked`. */
export interface LossFacts {
  since: number;
  acked: number;
  rows: LossRow[];
  /** The root's root-reset losses not numbered yet (level 32, §4.5): lossy until the allocator records them. */
  pending?: string[];
}

export class LossError extends Error {
  override name = "LossError";
}

type Row = Record<string, unknown>;
const lossOf = (r: Row): LossRow => ({
  loss: Number(r.loss),
  cause: String(r.cause),
  kind: r.kind === "legacy" ? "legacy" : "bump",
  scope: String(r.scope),
  gen: r.gen === null || r.gen === undefined ? null : Number(r.gen),
  at: Number(r.at),
  deployedAt: r.deployed_at === null || r.deployed_at === undefined ? null : Number(r.deployed_at),
  ackFast: Number(r.ack_fast ?? 0) === 1,
});

/** The registry's losses of an incarnation; `since` is at least every recorded number (a crash between the allocator's statements). */
export async function registryLosses(exec: RegistryExec, project: string, env: string, incarnation: string): Promise<LossFacts> {
  const [e] = await exec("SELECT dir_loss_since, dir_loss_acked FROM environments WHERE project = ? AND env = ?", project, env);
  const rows = (await exec("SELECT loss, cause, kind, scope, gen, at, deployed_at, ack_fast FROM dir_losses WHERE project = ? AND env = ? AND incarnation = ? ORDER BY loss", project, env, incarnation)).map(lossOf);
  const since = Math.max(Number(e?.dir_loss_since ?? 0), ...rows.map((r) => r.loss));
  return { since, acked: Number(e?.dir_loss_acked ?? 0), rows };
}

/** A bucketed environment's losses in the registry, with its quarantined names (`PreflightOptions.registryLosses`); null in the `global` layout. */
export async function directoryLosses(exec: RegistryExec, project: string, env: string): Promise<(LossFacts & { quarantined: string[] }) | null> {
  const d = await readDirectoryEnv(exec, project, env);
  if (d?.layout !== "buckets" || d.incarnation === null) return null;
  return { ...(await registryLosses(exec, project, env, d.incarnation)), quarantined: await registryQuarantine(exec, project, env) };
}

/** The union of the registry's and the root's facts (§4.4: readers take the maximum of each counter and the union of rows). */
export function mergeLosses(a: LossFacts, b: LossFacts | null | undefined): LossFacts {
  if (!b) return a;
  const rows = new Map(a.rows.map((r) => [r.cause, r]));
  // The root's state of a root-reset loss (rebuild, refinement) rides on the registry's row of the same cause.
  for (const r of b.rows) rows.set(r.cause, rows.has(r.cause) ? { ...r, ...rows.get(r.cause)!, ...pickRoot(r) } : r);
  // A pending reference is the root's own until the allocator numbers it: one the registry recorded meanwhile is a row.
  const pending = [...(a.pending ?? []), ...(b.pending ?? [])].filter((c, i, all) => all.indexOf(c) === i && !rows.has(c));
  return { since: Math.max(a.since, b.since), acked: Math.max(a.acked, b.acked), rows: [...rows.values()].sort((x, y) => x.loss - y.loss), ...(pending.length ? { pending } : {}) };
}
const pickRoot = (r: LossRow) => ({ ...(r.rebuilt !== undefined ? { rebuilt: r.rebuilt } : {}), ...(r.conservative !== undefined ? { conservative: r.conservative } : {}), ...(r.refined !== undefined ? { refined: r.refined } : {}) });

/**
 * The allocator (V9), seeded: records loss `cause` once and returns its number. `seed` is the root's `dir_loss_since`
 * as last read, so the first registry allocation after the root allocated (no registry until then) starts above every
 * number the root issued. `holder`: the statement runs only while that lock is held (null: no lock needed).
 */
type LossInsert = { project: string; env: string; incarnation: string; cause: string; kind: "legacy" | "bump"; scope: string; gen: number | null; seed?: number; holder: string | null; deployedAt?: number | null };

/**
 * The allocator's statement: the next loss number, inserted under the lock `holder` (when given) and, with `atGen`,
 * only while the environment's `dir_gen` is that generation (the bump's batch, §4.3 step 2). ON CONFLICT DO NOTHING:
 * on the cause (already recorded) or the number (a concurrent allocation took it: the caller retries).
 */
export function lossInsert(o: LossInsert & { atGen?: number }): { sql: string; params: unknown[] } {
  const { project, env, incarnation, cause } = o;
  const held = (o.holder === null ? "" : " AND dir_op = ?") + (o.atGen === undefined ? "" : " AND dir_gen = ?");
  return {
    sql: `INSERT INTO dir_losses (project, env, incarnation, loss, cause, kind, scope, gen, at, deployed_at)
       SELECT project, env, ?, MAX(dir_loss_since, dir_loss_acked, ?, COALESCE((SELECT MAX(loss) FROM dir_losses l WHERE l.project = e.project AND l.env = e.env AND l.incarnation = ?), 0)) + 1, ?, ?, ?, ?, ${D1_NOW_MS}, ?
       FROM environments e WHERE project = ? AND env = ?${held}
         AND NOT EXISTS (SELECT 1 FROM dir_losses WHERE project = ? AND env = ? AND incarnation = ? AND cause = ?)
       ON CONFLICT DO NOTHING`,
    params: [incarnation, o.seed ?? 0, incarnation, cause, o.kind, o.scope, o.gen, o.deployedAt ?? null, project, env, ...(o.holder === null ? [] : [o.holder]), ...(o.atGen === undefined ? [] : [o.atGen]), project, env, incarnation, cause],
  };
}

export async function allocateLoss(exec: RegistryExec, o: LossInsert): Promise<number> {
  const { project, env, incarnation, cause } = o;
  for (let tries = 0; tries < 5; tries++) {
    const ins = lossInsert(o);
    await exec(ins.sql, ...ins.params);
    const [row] = await exec("SELECT loss FROM dir_losses WHERE project = ? AND env = ? AND incarnation = ? AND cause = ?", project, env, incarnation, cause);
    if (row) {
      await exec("UPDATE environments SET dir_loss_since = MAX(dir_loss_since, ?) WHERE project = ? AND env = ?", Number(row.loss), project, env);
      return Number(row.loss);
    }
    if (o.holder !== null && (await readDirectoryEnv(exec, project, env))?.op !== o.holder) throw new LossError(`${project}/${env}: the directory lock was broken meanwhile; the loss ${cause} was not recorded (re-run)`);
  }
  throw new LossError(`${project}/${env}: the registry did not record the loss ${cause} (concurrent allocations); re-run`);
}

/**
 * The root's losses the registry lacks (allocated by the root before a registry was bound, §4.4), copied in by number
 * and cause, and the counters raised to the root's, before any registry allocation or ack. A number the registry holds
 * under another cause is two allocators' collision: refused, never overwritten.
 */
export async function adoptRootLosses(exec: RegistryExec, project: string, env: string, incarnation: string, root: LossFacts): Promise<number> {
  const reg = await registryLosses(exec, project, env, incarnation);
  const byCause = new Map(reg.rows.map((r) => [r.cause, r]));
  const byNumber = new Map(reg.rows.map((r) => [r.loss, r]));
  let copied = 0;
  for (const r of root.rows) {
    const same = byCause.get(r.cause);
    if (same) {
      if (same.loss !== r.loss) throw new LossError(`${project}/${env}: loss ${r.cause} is ${same.loss} in the registry and ${r.loss} in the directory root (two allocators)`);
      continue;
    }
    const taken = byNumber.get(r.loss);
    if (taken) throw new LossError(`${project}/${env}: loss ${r.loss} is ${taken.cause} in the registry and ${r.cause} in the directory root (two allocators)`);
    await exec("INSERT INTO dir_losses (project, env, incarnation, loss, cause, kind, scope, gen, at, deployed_at, ack_fast) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING", project, env, incarnation, r.loss, r.cause, r.kind, r.scope, r.gen, r.at, r.deployedAt, r.ackFast ? 1 : 0);
    copied++;
  }
  if (root.since > reg.since || root.acked > reg.acked) {
    await exec("UPDATE environments SET dir_loss_since = MAX(dir_loss_since, ?), dir_loss_acked = MAX(dir_loss_acked, ?) WHERE project = ? AND env = ?", root.since, root.acked, project, env);
  }
  return copied;
}

/** The record the root takes (`POST /shards/losses { record }`). */
const recordBody = (r: LossRow) => ({ record: { loss: r.loss, cause: r.cause, kind: r.kind, scope: r.scope, gen: r.gen, at: r.at, deployedAt: r.deployedAt } });

/**
 * BB5's re-send (and the mirror of every registry loss): the registry's losses the root lacks, then the registry's
 * latest ack with its stored `ack_fast`, to the directory root. `recordsOnly`: the records alone (`ack-loss` before its verdict; its ack goes after). `always`: the ack is re-sent whatever the root reports
 * (every `ack-loss` run); otherwise only when the root is behind (every other new-CLI registry writer: `ember deploy`,
 * `migrate`). A re-sent ack carries the flag stored on its row, never one recomputed. Throws when the root cannot be
 * read or refuses.
 */
export async function syncRootLosses(o: { exec: RegistryExec; project: string; env: string; incarnation: string; admin: AdminTarget; status?: MigrationStatus | null; always?: boolean; recordsOnly?: boolean; log?: (l: string) => void }): Promise<{ records: number; ack: number | null }> {
  // A registry with no loss and no ack: the root cannot be behind it (nothing to read, nothing to send).
  const mine = await registryLosses(o.exec, o.project, o.env, o.incarnation);
  if (!o.always && mine.since === 0 && mine.acked === 0) return { records: 0, ack: null };
  const status = o.status ?? (await directoryStatus(o.admin));
  if (!status || status.layout !== "buckets") return { records: 0, ack: null };
  if (status.root !== "decided") throw new LossError(`the directory root answered "${status.root}"${status.mismatch ? ` (${status.mismatch})` : ""}: its losses cannot be compared with the registry's`);
  const root = status.losses ?? { since: 0, acked: 0, rows: [] };
  await adoptRootLosses(o.exec, o.project, o.env, o.incarnation, root);
  const reg = await registryLosses(o.exec, o.project, o.env, o.incarnation);
  // The root's rows by cause, with whether it holds their deployment time: a row it holds without one (a bump whose
  // last record was lost, slice 6a′) is re-sent once the registry has it.
  const known = new Map(root.rows.map((r) => [r.cause, r.deployedAt ?? null]));
  // The root answers its newest rows only: an older row it does not list is one it holds when its counter covers it.
  const oldest = root.rows.length ? Math.min(...root.rows.map((r) => r.loss)) : Infinity;
  let records = 0;
  for (const r of reg.rows) {
    if ((known.has(r.cause) && !(known.get(r.cause) === null && r.deployedAt !== null)) || (r.loss < oldest && r.loss <= root.since && root.rows.length >= 100)) continue;
    await adminRequest(o.admin, "POST", "/api/_ember/shards/losses", recordBody(r));
    records++;
  }
  let ack: number | null = null;
  if (!o.recordsOnly && reg.acked > 0 && (o.always || root.acked < reg.acked)) {
    const fast = reg.rows.find((r) => r.loss === reg.acked)?.ackFast === true;
    await adminRequest(o.admin, "POST", "/api/_ember/shards/losses", { ack: { loss: reg.acked, fast } });
    ack = reg.acked;
  }
  if ((records || (ack !== null && root.acked < reg.acked)) && o.log) o.log(`  directory root: ${records ? `${records} loss record(s)` : ""}${records && ack !== null ? " and " : ""}${ack !== null ? `the ack of loss ${ack}` : ""} re-sent (it was behind the registry)`);
  return { records, ack };
}

// ------------------------------------------------------------------------------------------------ the ack rule

/** Two days: a `legacy` loss's wait after `max(t0, opened_at)` (§4.4, §9.3: the fixed 24 h spread, twice). */
export const LEGACY_WAIT_MS = 2 * 24 * 3_600_000;
/** The longest retry interval after a failed re-registration (1 h plus 50% jitter, m10). */
export const RETRY_MAX_MS = 90 * 60_000;
/** W's floor (§4.3): 600 s. */
export const W_FLOOR_MS = 600_000;

/** A scope bucket's shed record for a generation (§4.3, m10, CR3, DD1): `/shards/buckets`, slice 6a′. */
export interface ShedRecord {
  n: number;
  /** The bucket's clock, ms: its last shed, late re-registration, failure it saw, or its watch's start or gap. */
  lastAt: number;
  watch: "running" | "stopped";
}

/** What `ack-loss` checks a loss against. Every time is D1's or Cloudflare's, never the CLI host's (W2). */
export interface LossInputs {
  now: number;
  /** Each active version's pinned `capabilities.directory`, or why it could not be read. */
  versions: ReadonlyArray<{ id: string; dir: VersionDirectory | { error: string } }>;
  /** The holding period's start (null: unknown), and where it came from. */
  t0: { at: number | null; source: "history" | "history-window" | "dir_deployments" | null; why?: string };
  /** `migrate`'s record: opened, and when (D1 ms). */
  migration: { openedAt: number | null };
  /** W per bucket in ms (from `EMBER_DIR_GEN`'s map, never below the 600 s floor). */
  w(b: number): number;
  /** The scope buckets' shed records for the loss's generation (null: unreadable, e.g. a runtime without `shards-buckets`). */
  shed: ReadonlyMap<number, ShedRecord | null> | null;
  n: number;
}

/** A loss's verdict: `hard` cannot be waived; `wait` are time conditions (`--force` waives them). */
export interface LossVerdict {
  loss: number;
  hard: string[];
  wait: string[];
  /** Acknowledging now skips the `2W` wait of a root-reset loss (BB5's `ack_fast`). */
  fast: boolean;
  /** When every time condition holds (null: unknown, or no time condition). */
  readyAt: number | null;
}

/** The buckets of a loss's scope. */
const scopeOf = (r: Pick<LossRow, "scope">, n: number): number[] => (r.scope === "all" ? Array.from({ length: n }, (_, b) => b) : r.scope.split(",").map(Number));

/**
 * The buckets of `scope` for which a version does not carry generation `g`: `need(b)` from its per-bucket generations
 * (level 30); an older runtime's single `gen` stands for every bucket.
 */
export const bucketsBelow = (dir: Pick<VersionDirectory, "gen" | "gens">, scope: string, n: number, g: number): number[] =>
  scopeOf({ scope }, n).filter((b) => (dir.gens ? Math.max(dir.gens.all, dir.gens.b[String(b)] ?? 0) : dir.gen) < g);
const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Whether loss `r` is recovered (§4.4). Every active version must report `layout = buckets` (and, for a bump, the
 * bump's generation). Then by cause:
 * - `flip:` (`legacy`): the migration is open and `now ≥ max(t0, opened_at) + 2 × 24 h`;
 * - `bump:<g>`: deployed, its occupancy rebuild finished (§4.5; unknown refuses, `--force` does not waive it), every scope bucket holds a shed record for `g` (the progress read starts the watch of one
 *   that does not) and `now ≥ last_at + max(2 W_b, 90 min)` for each (m10, CR3: a mitigation with a known limitation,
 *   DD12: a failure no bucket saw can still let the ack land while that shard's retry is pending), and
 *   `now ≥ t0 + 2 · max W`;
 * - `root-reset:` / `root-reset-evidence:`: its occupancy rebuild finished and `now ≥ at + 2 · max W`; a conservative
 *   loss refined `new` (M3, Y5) needs no wait, and an ack before `at + 2 · max W` is flagged `fast`.
 */
export function lossVerdict(r: LossRow, x: LossInputs): LossVerdict {
  const hard: string[] = [];
  const wait: string[] = [];
  let readyAt: number | null = null;
  const until = (at: number, what: string) => {
    readyAt = Math.max(readyAt ?? 0, at);
    if (x.now < at) wait.push(`${what} (until ${iso(at)})`);
  };
  const g = r.kind === "bump" ? (r.gen ?? 0) : null;
  const rootReset = /^root-reset(-evidence)?:/.test(r.cause);
  for (const v of x.versions) {
    if ("error" in v.dir) hard.push(`active version ${v.id}: its capabilities could not be read (${v.dir.error})`);
    else if (v.dir.layout !== "buckets") hard.push(`active version ${v.id} reports the ${v.dir.layout} layout`);
    // H7: a version that does not carry the bump (a rollback), for some bucket of the scope.
    else if (g !== null && !rootReset) {
      const dir = v.dir;
      const low = bucketsBelow(dir, r.scope, x.n, g);
      if (low.length) hard.push(dir.gens ? `active version ${v.id} does not carry the bump's generation ${g} for bucket(s) ${low.slice(0, 8).join(", ")}${low.length > 8 ? ", …" : ""}` : `active version ${v.id} carries generation ${dir.gen}, not the bump's ${g}`);
    }
  }
  if (!x.versions.length) hard.push("no active version could be listed");
  const scope = scopeOf(r, x.n);
  const maxW = Math.max(W_FLOOR_MS, ...scope.map((b) => x.w(b)));
  if (r.kind === "legacy") {
    if (x.migration.openedAt === null) hard.push("the migration is not open");
    else if (x.t0.at === null) wait.push(`the holding period's start is unknown (${x.t0.why ?? "no deployment history"})`);
    else until(Math.max(x.t0.at, x.migration.openedAt) + LEGACY_WAIT_MS, "2 × 24 h after max(t0, opened_at): legacy shards active since then re-registered");
    return { loss: r.loss, hard, wait, fast: false, readyAt };
  }
  if (rootReset) {
    if (r.rebuilt !== true) hard.push(r.rebuilt === false ? "its occupancy rebuild has not finished" : "its occupancy rebuild's state is unknown (the directory root does not report it)");
    const skip = r.conservative === true && r.refined === "new";
    if (!skip) until(r.at + 2 * maxW, "2W after the reset: shards the root could not vouch for re-registered");
    return { loss: r.loss, hard, wait, fast: x.now < r.at + 2 * maxW, readyAt };
  }
  if (r.deployedAt === null) hard.push(`its bump (generation ${g}) never deployed`);
  // §4.5: a bump's loss stays unacknowledged until the root's occupancy rebuild of its scope finished; unknown (a
  // runtime that does not report it) refuses too. Not a time condition: `--force` does not waive it (review A B1).
  if (r.rebuilt !== true) hard.push(r.rebuilt === false ? "its occupancy rebuild has not finished (the directory root's alarm retries it)" : "its occupancy rebuild's state is unknown (the directory root does not report it)");
  if (x.t0.at === null) wait.push(`the holding period's start is unknown (${x.t0.why ?? "no deployment history"})`);
  else until(x.t0.at + 2 * maxW, "2W after the holding period's start: active shards re-registered");
  if (x.shed === null) hard.push("the scope buckets' shed records cannot be read (a runtime without shards-buckets): a shed or failed re-registration would go unseen");
  else
    for (const b of scope) {
      const s = x.shed.get(b) ?? null;
      // Not a time condition: `--force` is for a shard that keeps failing (EE17), which presupposes a record (5a-6).
      if (!s) hard.push(`bucket ${b} holds no shed record for generation ${g} yet (the progress read started its watch; re-run once it records one)`);
      else until(s.lastAt + Math.max(2 * x.w(b), RETRY_MAX_MS), `bucket ${b}: max(2W, 90 min) after its last re-registration record`);
    }
  return { loss: r.loss, hard, wait, fast: false, readyAt };
}

/** W per bucket from `EMBER_DIR_GEN`'s value (`{"all":[g,W],"b":{"<b>":[g,W]}}`, W in seconds), floored at 600 s. */
export function windowOf(genMap: string | null): (b: number) => number {
  let all = 0;
  let per: Record<string, unknown> = {};
  try {
    const m = genMap ? (JSON.parse(genMap) as { all?: unknown; b?: Record<string, unknown> }) : {};
    if (Array.isArray(m.all) && Number.isFinite(m.all[1])) all = Number(m.all[1]);
    if (m.b && typeof m.b === "object") per = m.b;
  } catch {
    // An unreadable map: W's floor (generation 0 everywhere, no bump).
  }
  return (b) => {
    const e = per[String(b)];
    return Math.max(W_FLOOR_MS, all * 1000, Array.isArray(e) && Number.isFinite(e[1]) ? Number(e[1]) * 1000 : 0);
  };
}

/**
 * The holding period's start t0 (§4.4): the latest deployment since which every deployed version is the anchor (the
 * version whose deploy carried the loss's layout or bump) or one created after it (uploads keep secrets). From the
 * Cloudflare deployments history (sorted newest first here, versions ordered by their upload number); a rollback to an
 * older version restarts the clock. When the anchor is older than the listed versions (one page of the newest), every
 * listed version is newer and carries it, and an unlisted one is taken as not carrying it (a rollback, the
 * conservative reading): if the history shows one, t0 is the first deployment after the newest such
 * (`history-window`, said out loud). Only when the history cannot tell (unreadable, or it shows no rollback past an
 * unlisted anchor) does t0 come from the registry's `dir_deployments` rows, which only new-CLI deploys write: a
 * rollback made by another tool is then invisible, and the caller says it relies on them.
 */
export function holdingStart(o: {
  anchor: { version: string; at: number } | null;
  history: { deployments: ReadonlyArray<{ at: number; versions: readonly string[] }>; order: ReadonlyMap<string, number> } | null;
}): LossInputs["t0"] {
  if (!o.anchor) return { at: null, source: null, why: "no new-CLI deploy of the bucketed layout is recorded in dir_deployments" };
  const h = o.history;
  if (h && h.deployments.length) {
    const mine = h.order.get(o.anchor.version);
    const carries = mine !== undefined ? (v: string) => (h.order.get(v) ?? -1) >= mine : (v: string) => h.order.has(v);
    const newestFirst = [...h.deployments].sort((a, b) => b.at - a.at);
    let t0: number | null = null;
    let broke = false;
    for (const d of newestFirst) {
      if (!d.versions.length || !d.versions.every(carries)) {
        broke = true;
        break;
      }
      t0 = d.at;
    }
    if (t0 === null) return { at: null, source: "history", why: "the deployed versions do not carry it (a rollback)" };
    if (mine !== undefined) return { at: Math.max(t0, o.anchor.at), source: "history" };
    if (broke) return { at: Math.max(t0, o.anchor.at), source: "history-window" };
  }
  return { at: o.anchor.at, source: "dir_deployments" };
}

// ------------------------------------------------------------------------------------------------ ack-loss

export interface AckLossDeps {
  exec: RegistryExec;
  project: string;
  env: string;
  admin: AdminTarget;
  /** The versions serving traffic now. */
  activeVersions(): Promise<string[]>;
  readVersion(id: string): Promise<VersionDirectory | { error: string }>;
  /** The deployments history (newest first, `at` = Cloudflare's `created_on`) and the versions' upload order; null: unreadable. */
  history(): Promise<{ deployments: Array<{ at: number; versions: string[] }>; order: Map<string, number> } | null>;
  /** The scope buckets' shed records for `gen` (`/shards/buckets?t0=`, slice 6a′); null when the runtime does not serve them. */
  shed(o: { gen: number; scope: number[]; t0: number | null }): Promise<Map<number, ShedRecord | null> | null>;
  log(line: string): void;
}

/**
 * `ember shards directory ack-loss <L> [--force]` (§4.4, §15 row 4). Returns the acknowledged loss. Throws a
 * `LossError` naming every condition that is not met; no acknowledgement is written then (a refused run may still
 * have copied in the root's rows the registry lacked and raised a counter a crashed allocation left behind: repairs
 * under the lock, never an ack).
 */
export async function ackLossCommand(deps: AckLossDeps, L: number, o: { force?: boolean } = {}): Promise<number> {
  const { exec, project, env, log } = deps;
  const where = `${project}/${env}`;
  if (!Number.isSafeInteger(L) || L < 1) throw new LossError("ack-loss takes a loss number ≥ 1 (see `ember shards directory status`)");
  const d0 = await readDirectoryEnv(exec, project, env);
  if (!d0) throw new LossError(`the registry has no environment ${where}`);
  if (d0.layout !== "buckets" || d0.incarnation === null) throw new LossError(`${where} is not bucketed: it records no loss`);
  // m1: under the registry lock; a crashed earlier run's lock is taken over (the command is idempotent).
  const lock = await DirectoryLock.acquire(exec, project, env, "ack-loss", { rerun: true });
  try {
    const d = (await readDirectoryEnv(exec, project, env)) as DirectoryEnv;
    const inc = d.incarnation!;
    const status = await directoryStatus(deps.admin);
    if (!status || status.layout !== "buckets" || status.root !== "decided") throw new LossError(`${where}: the directory root answered ${status ? `"${status.root}" (layout ${status.layout})${status.mismatch ? `: ${status.mismatch}` : ""}` : "nothing (a runtime without the bucketed catalog)"}; retry once it answers`);
    await adoptRootLosses(exec, project, env, inc, status.losses ?? { since: 0, acked: 0, rows: [] });
    // A crash between the allocator's statements left a row above the counter: raised here, under the lock.
    await exec(`UPDATE environments SET dir_loss_since = MAX(dir_loss_since, COALESCE((SELECT MAX(loss) FROM dir_losses WHERE project = ? AND env = ? AND incarnation = ?), 0)) WHERE project = ? AND env = ? AND dir_op = ?`, project, env, inc, project, env, lock.holder);
    // The registry's losses the root lacks go first: a `bump:` record is what starts its occupancy rebuild, and the
    // verdict reads that rebuild's state from the root (§4.5, review A B1). Re-read when something was sent.
    const pre = await syncRootLosses({ exec, project, env, incarnation: inc, admin: deps.admin, status, recordsOnly: true, log });
    const root = pre.records > 0 ? ((await directoryStatus(deps.admin)) ?? status) : status;
    const facts = mergeLosses(await registryLosses(exec, project, env, inc), root.losses);
    if (L > facts.since) throw new LossError(`${where}: no loss ${L} is recorded (the newest is ${facts.since || "none"})`);
    if (L <= facts.acked) log(`${where}: loss ${L} is already acknowledged (up to ${facts.acked})`);
    else {
      if (L < facts.since) throw new LossError(`${where}: loss ${facts.since} exists; acknowledge that one (it covers loss ${L})`);
      const open = facts.rows.filter((r) => r.loss > facts.acked && r.loss <= L);
      const missing = Array.from({ length: L - facts.acked }, (_, i) => facts.acked + 1 + i).filter((n) => !open.some((r) => r.loss === n));
      const verdicts = await verdictsOf(deps, d, status, open);
      for (const v of verdicts) {
        const r = open.find((x) => x.loss === v.loss)!;
        log(`loss ${v.loss} (${r.cause}, scope ${r.scope}, recorded ${iso(r.at)}): ${v.hard.length ? "cannot be acknowledged" : v.wait.length ? (o.force ? "time conditions waived (--force)" : "not recovered yet") : "recovered"}`);
        for (const h of v.hard) log(`    ✗ ${h}`);
        for (const w of v.wait) log(`    … ${w}`);
      }
      const hard = [...missing.map((n) => `loss ${n}: no row is recorded for it (re-run the operation that recorded it)`), ...verdicts.flatMap((v) => v.hard.map((h) => `loss ${v.loss}: ${h}`))];
      if (hard.length) throw new LossError(`${where}: loss ${L} cannot be acknowledged:\n${hard.map((h) => `  - ${h}`).join("\n")}`);
      const waits = verdicts.flatMap((v) => v.wait.map((w) => `loss ${v.loss}: ${w}`));
      if (waits.length && !o.force) {
        const at = Math.max(...verdicts.map((v) => v.readyAt ?? 0));
        throw new LossError(`${where}: loss ${L} is not recovered yet${at ? ` (re-run after ${iso(at)})` : ""}:\n${waits.map((w) => `  - ${w}`).join("\n")}\n--force waives these time conditions (idle shards stay missing until their next activity)`);
      }
      // BB5: whether this ack skips a root-reset loss's 2W wait, stored on row L (re-written by a re-run until acked).
      const fast = verdicts.some((v) => v.fast);
      await exec(`UPDATE dir_losses SET ack_fast = ? WHERE project = ? AND env = ? AND incarnation = ? AND loss = ? AND EXISTS (SELECT 1 FROM environments WHERE project = ? AND env = ? AND dir_loss_acked < ? AND dir_op = ?)`, fast ? 1 : 0, project, env, inc, L, project, env, L, lock.holder);
      // The compare-and-set that names the loss: one racing a newer loss (recorded outside the lock) fails.
      const [won] = await exec(`UPDATE environments SET dir_loss_acked = ? WHERE project = ? AND env = ? AND dir_loss_since = ? AND dir_loss_acked < ? AND dir_op = ? RETURNING 1 AS ok`, L, project, env, L, L, lock.holder);
      if (!won) {
        const now = await registryLosses(exec, project, env, inc);
        const e = await readDirectoryEnv(exec, project, env);
        if (now.acked < L) {
          if (e?.op !== lock.holder) throw new LossError(`${where}: the directory lock was broken meanwhile; nothing was acknowledged (re-run)`);
          throw new LossError(`${where}: loss ${now.since} exists; acknowledge that one`);
        }
        // Acked meanwhile (this run's own answer lost): the re-send below completes it.
      }
      log(`${where}: loss ${L} acknowledged${fast ? " (before the 2W wait: ack_fast)" : ""}${o.force && waits.length ? " (--force)" : ""}`);
    }
    // BB5 (1): every run re-sends the registry's latest ack, with its stored flag, whatever the root reports.
    const sent = await syncRootLosses({ exec, project, env, incarnation: inc, admin: deps.admin, always: true, log }).catch((e: unknown) => {
      throw new LossError(`${where}: the registry holds the acknowledgement, but the directory root did not take it (${(e as Error).message}); re-run \`ember shards directory ack-loss ${L}\` to re-send it`);
    });
    if (sent.ack !== null) log(`  directory root: acknowledged up to loss ${sent.ack}`);
    return L;
  } finally {
    await lock.release();
  }
}

/** Every loss's verdict, with the inputs read once. */
async function verdictsOf(deps: AckLossDeps, d: DirectoryEnv, status: MigrationStatus, open: LossRow[]): Promise<LossVerdict[]> {
  if (!open.length) return [];
  const { exec, project, env } = deps;
  const [now] = await exec(`SELECT ${D1_NOW_MS} AS now`);
  const ids = await deps.activeVersions();
  const versions = await Promise.all(ids.map(async (id) => ({ id, dir: await deps.readVersion(id) })));
  const deployments = (await exec("SELECT version_id, at FROM dir_deployments WHERE project = ? AND env = ? AND incarnation = ? ORDER BY at, version_id", project, env, d.incarnation)).map((r) => ({ version: String(r.version_id), at: Number(r.at) }));
  const history = await deps.history().catch(() => null);
  const [mig] = await exec("SELECT dir_migrate FROM environments WHERE project = ? AND env = ?", project, env);
  const openedAt = typeof mig?.dir_migrate === "string" ? ((JSON.parse(mig.dir_migrate) as { openedAt?: number }).openedAt ?? null) : null;
  const w = windowOf(d.genMap);
  const out: LossVerdict[] = [];
  for (const r of open) {
    // The anchor: the first new-CLI deploy of the bucketed layout (legacy), or the bump's own deploy.
    const from = r.kind === "legacy" ? -Infinity : (r.deployedAt ?? Infinity);
    const anchor = deployments.find((x) => x.at >= from) ?? null;
    const t0 = holdingStart({ anchor, history });
    if (t0.source === "history-window") deps.log(`  loss ${r.loss}: its anchor is older than the listed versions, and the deployments history shows one of an unlisted (older) version: the holding period starts at the deployment after it, ${iso(t0.at!)} (the conservative reading)`);
    if (t0.source === "dir_deployments") deps.log(`  loss ${r.loss}: the deployments history cannot tell when its holding period started; relying on the registry's dir_deployments rows (a rollback made by another tool is not seen)`);
    const g = r.gen ?? 0;
    const shed = r.kind === "bump" && !/^root-reset/.test(r.cause) ? await deps.shed({ gen: g, scope: scopeOf(r, d.n ?? 0), t0: t0.at }) : new Map<number, ShedRecord | null>();
    out.push(lossVerdict(r, { now: Number(now?.now), versions, t0, migration: { openedAt: status.state === "open" || status.state === undefined ? openedAt : null }, w, shed, n: d.n ?? 0 }));
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ the archive scrub

/**
 * The archive scrub's directory refusals (§4.4 layer 1, §15 row 8, I8), in the `buckets` layout only (a `global`
 * environment has no loss, quarantine or `unchecked` row, so nothing here applies to it): any recorded loss,
 * acknowledged or not (except a conservative root-reset loss refined `new` by positive evidence and acknowledged, Y5),
 * a pending root-reset loss, an occupancy cross-check that found a pair the root lacked or did not run (V1), a
 * non-empty quarantine in the registry, and an `unchecked` row: a listed name holding U+FFFD, which may be the canonical form of a name that does not route to its
 * shard (F14). `--accept-directory-loss` overrides them. Empty: none.
 */
export function scrubRefusals(o: { layout: "global" | "buckets"; losses: LossFacts; quarantined: number; catalog: readonly string[]; pending?: string | null; occupancy?: OccupancyFinding }): string[] {
  if (o.layout !== "buckets") return [];
  const out: string[] = [];
  const counted = o.losses.rows.filter((r) => !(r.conservative === true && r.refined === "new" && r.loss <= o.losses.acked && /^root-reset:/.test(r.cause)));
  const unrowed = o.losses.since > Math.max(0, ...o.losses.rows.map((r) => r.loss));
  if (counted.length || unrowed) out.push(`the directory recorded loss(es) ${[...counted.map((r) => `${r.loss} (${r.cause})`), ...(unrowed ? [`${o.losses.since}`] : [])].join(", ")}: shards may be missing from the list, acknowledged or not`);
  const pending = o.pending ?? (o.losses.pending?.length ? o.losses.pending.join(", ") : null);
  if (pending) out.push(`a root-reset loss is pending (${pending})`);
  // §4.5 V1: a bucket holding a group the root lacked (repaired by the check: a re-run can pass), or a check that did not run.
  if (o.occupancy && "error" in o.occupancy) out.push(`the occupancy cross-check did not run (${o.occupancy.error})`);
  else if (o.occupancy?.missing.length) out.push(`the occupancy cross-check found ${o.occupancy.missing.length} group(s) the directory root did not list (${o.occupancy.missing.slice(0, 5).join(", ")}): the list may have missed their shards; run again`);
  else if (o.occupancy?.errors.length) out.push(`the occupancy cross-check could not read ${o.occupancy.errors.length} bucket(s) (${o.occupancy.errors.slice(0, 3).join("; ")})`);
  if (o.quarantined > 0) out.push(`${o.quarantined} name(s) are quarantined in the registry (\`ember shards directory status --quarantine\`)`);
  const unchecked = o.catalog.filter((s) => s.includes("�"));
  if (unchecked.length) out.push(`${unchecked.length} listed shard name(s) are unchecked (a lone surrogate canonicalized to U+FFFD may not route to its shard): ${unchecked.slice(0, 5).map((s) => JSON.stringify(s)).join(", ")}`);
  return out;
}

/**
 * What the scrub's refusals read (§4.4 layer 1): the registry's layout, its losses merged with the root's, and the
 * registry's quarantine list (`dir_migrate.quarantined`). A `global` environment answers without reading the root or
 * its loss rows: nothing in it can trigger a refusal. Throws (no `--accept-directory-loss` past it) while a catalog
 * migration is unfinished, or when it was lossy and its `flip:` loss is not recorded (review A on #365, M1): the
 * catalog's facts are not settled then, and a lossy migration's loss must be on record before any scrub.
 */
export async function scrubFacts(exec: RegistryExec, project: string, env: string, admin: AdminTarget): Promise<{ layout: "global" | "buckets"; losses: LossFacts; quarantined: number; occupancy?: OccupancyFinding }> {
  const d = await readDirectoryEnv(exec, project, env);
  const none = { since: 0, acked: 0, rows: [] };
  const [m] = await exec("SELECT dir_migrate FROM environments WHERE project = ? AND env = ?", project, env);
  const rec = typeof m?.dir_migrate === "string" ? (JSON.parse(m.dir_migrate) as { step?: unknown; lossy?: unknown; incarnation?: unknown; quarantined?: unknown }) : null;
  if (rec && rec.step !== "opened" && rec.step !== "done" && rec.step !== "aborted") {
    throw new LossError(`a shard catalog migration is unfinished (step ${String(rec.step)}): the catalog may miss shards until it finishes; finish it with \`ember shards directory migrate\` (or --abort it), then scrub`);
  }
  if (!d || d.layout !== "buckets" || d.incarnation === null) return { layout: "global", losses: none, quarantined: 0 };
  const q = rec?.quarantined ?? [];
  if (!Array.isArray(q)) throw new LossError("the registry's quarantine list (dir_migrate.quarantined) is not a list");
  const status = await directoryStatus(admin);
  if (status?.mismatch) throw new LossError(`the directory root refuses every call: ${status.mismatch}`);
  if (status?.rootLayout === false) throw new LossError("the directory root holds no layout (it lost it): its losses cannot be read");
  if (!status || status.layout !== "buckets" || status.root !== "decided") throw new LossError(`the directory root answered ${status ? `"${status.root}"` : "nothing"}: its losses cannot be read`);
  const losses = mergeLosses(await registryLosses(exec, project, env, d.incarnation), status.losses);
  if (rec?.lossy === true && !losses.rows.some((r) => r.cause === `flip:${d.incarnation}`)) {
    throw new LossError(`the catalog migration was lossy, but its loss (flip:${d.incarnation}) is not recorded: re-run \`ember shards directory migrate\` to record it, then scrub`);
  }
  return { layout: "buckets", losses, quarantined: q.length, occupancy: await occupancyFinding(admin) };
}

/** The registry's quarantine list (`dir_migrate.quarantined`, §9.1): names `migrate` could not place; throws when it is not a list. */
export async function registryQuarantine(exec: RegistryExec, project: string, env: string): Promise<string[]> {
  const [m] = await exec("SELECT dir_migrate FROM environments WHERE project = ? AND env = ?", project, env);
  const q = typeof m?.dir_migrate === "string" ? ((JSON.parse(m.dir_migrate) as { quarantined?: unknown }).quarantined ?? []) : [];
  if (!Array.isArray(q)) throw new LossError("the registry's quarantine list (dir_migrate.quarantined) is not a list");
  return q.map((x: { shard?: unknown }) => String(x?.shard));
}

/** The occupancy cross-check's outcome for a reader that needs completeness (§4.5, V1); `error`: it could not run. */
export type OccupancyFinding = { missing: string[]; errors: string[] } | { error: string };

/** Runs the occupancy cross-check (level 32); a runtime without `shards-occupancy-cross-check` cannot show completeness. */
async function occupancyFinding(admin: AdminTarget): Promise<OccupancyFinding> {
  try {
    const f = ((await adminRequest(admin, "GET", "/api/_ember/capabilities")) as { features?: unknown }).features;
    if (!Array.isArray(f) || !f.includes(OCCUPANCY_CHECK_FEATURE)) return { error: "this runtime does not serve shards-occupancy-cross-check (admin API level 32)" };
    return await occupancyCheck(admin);
  } catch (e) {
    // A mismatch is the root refusing every call (§4.5): the scrub stops on it, past `--accept-directory-loss` too.
    if (e instanceof DirectoryMismatchError) throw new LossError(e.message);
    return { error: (e as Error).message };
  }
}

/**
 * The Worker's deployments history as `holdingStart` reads it: deployments newest first with Cloudflare's
 * `created_on`, and the versions' upload order (`number`). The API lists the newest versions only (one page of 100):
 * a version it does not list is unknown, so the history cannot tell and the caller falls back to `dir_deployments`.
 */
export async function cloudflareHistory(client: CfClient, worker: string): Promise<{ deployments: Array<{ at: number; versions: string[] }>; order: Map<string, number> } | null> {
  const d = await client.call<{ deployments?: Array<{ created_on?: string; versions?: Array<{ version_id?: string }> }> }>("GET", `/workers/scripts/${worker}/deployments`);
  const order = await uploadedVersions(client, worker);
  const deployments = listed(d?.deployments, `GET /workers/scripts/${worker}/deployments`).map((x) => ({ at: Date.parse(x.created_on ?? ""), versions: (x.versions ?? []).map((y) => String(y.version_id)) }));
  if (!deployments.length || deployments.some((x) => !Number.isFinite(x.at))) return null;
  return { deployments, order };
}

/** The Worker's newest versions (one page of 100), each with its number, which goes up with every upload: a rollback brings back a lower one. */
export async function uploadedVersions(client: CfClient, worker: string, o: CfCallOptions = {}): Promise<Map<string, number>> {
  const v = await client.call<{ items?: Array<{ id?: string; number?: number }> }>("GET", `/workers/scripts/${worker}/versions?per_page=100`, undefined, o);
  return new Map(listed(v?.items, `GET /workers/scripts/${worker}/versions`).filter((x) => typeof x.id === "string" && Number.isSafeInteger(x.number)).map((x) => [x.id!, x.number!]));
}

/** The versions serving traffic now (the newest deployment's). */
export async function activeVersionIds(client: CfClient, worker: string): Promise<string[]> {
  return (await deployments(client, worker))[0]?.versions ?? [];
}

/** The Worker's most recently uploaded version, deployed or not; null: unreadable. An upload that keeps secrets takes them from it. */
export async function latestVersion(client: CfClient, worker: string): Promise<string | null> {
  const r = await client.request<{ items?: Array<{ id: string }> }>("GET", `/workers/scripts/${worker}/versions?per_page=1`);
  return r.success ? (r.result?.items?.[0]?.id ?? null) : null;
}

/** A deployment as Cloudflare lists it. Going back to an earlier version makes another one, with an id of its own. `split`: the shares of its versions. */
export type Deployment = { id: string | null; versions: string[]; split?: string };
type RawDeployment = { id?: string; versions?: Array<{ version_id?: string; percentage?: number }> };
async function deploymentsPage(client: CfClient, worker: string, query = ""): Promise<Deployment[]> {
  const d = await client.call<{ deployments?: RawDeployment[] }>("GET", `/workers/scripts/${worker}/deployments${query}`);
  return listed(d?.deployments, `GET /workers/scripts/${worker}/deployments`).map((x) => ({ id: x.id ?? null, versions: (x.versions ?? []).map((v) => v.version_id ?? ""), split: (x.versions ?? []).map((v) => `${v.version_id}:${v.percentage}`).sort().join() }));
}
/** The Worker's newest deployments, the one in service first: one page, which is 10 unless Cloudflare changes it. */
export const deployments = (client: CfClient, worker: string): Promise<Deployment[]> => deploymentsPage(client, worker);
/** What Cloudflare gives in one page at most, and the pages that are worth reading. */
const DEPLOYMENTS_PAGE = 100;
const DEPLOYMENTS_PAGES = 10;
/** The newest deployments, back to the oldest of `ids`. One of them that is not in the answer is not in Cloudflare's list: too old, or deleted. */
export async function deploymentsBackTo(client: CfClient, worker: string, ids: readonly string[]): Promise<Deployment[]> {
  const has = (all: readonly Deployment[]) => ids.every((id) => all.some((d) => d.id === id));
  let all = await deployments(client, worker);
  if (has(all)) return all;
  all = [];
  for (let page = 1; page <= DEPLOYMENTS_PAGES; page++) {
    const rows = await deploymentsPage(client, worker, `?per_page=${DEPLOYMENTS_PAGE}&page=${page}`);
    // One that was made meanwhile moves the others down by a place.
    const more = rows.filter((d) => d.id === null || !all.some((x) => x.id === d.id));
    all.push(...more);
    if (rows.length < DEPLOYMENTS_PAGE || !more.length || has(all)) break;
  }
  return all;
}
/** The waits for that list to have a deployment that was just made. */
const LISTED_MS = [1_000, 4_000, 10_000];
/** The list once `has` is true of it, or as it is after the last wait. */
export async function deploymentsWith(client: CfClient, worker: string, has: (all: readonly Deployment[]) => boolean, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<Deployment[]> {
  for (let i = 0; ; i++) {
    const all = await deployments(client, worker);
    if (i === LISTED_MS.length || has(all)) return all;
    await sleep(LISTED_MS[i]!);
  }
}
/** Where the list has the deployment that put a new version in service: the oldest that has it. -1: nowhere. */
export const putLive = (all: readonly Deployment[], versionId: string | null): number => all.findLastIndex((d) => versionId !== null && d.versions.includes(versionId));
/** Cloudflare's ids of the deployments that a deploy made after its version's own, the oldest first; null: which one it was is not known. */
export type OwnDeployments = ReadonlyArray<string | null>;
/** Whether the list begins with the deployment of `versionId`, and `own` on top of it: nobody else put anything in service since. */
export const onlyOwn = (all: readonly Deployment[], versionId: string | null, own: OwnDeployments): boolean =>
  putLive(all, versionId) === own.length && own.every((id, i) => id !== null && all[own.length - 1 - i]!.id === id);
