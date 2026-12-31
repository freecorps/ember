// The bucketed catalog's generation bump (#218 slice 6a′, docs/design/catalog.md §4.3, §15 row 3):
// `ember shards directory reregister [--bucket b]… --yes`, and the CLI's reader of `GET /shards/buckets` (§6.2), which
// `ack-loss`'s shed rule, `reregister`'s windows and `status` read.
//
// `reregister` runs under the registry lock (the plain `dir_op` compare-and-set, D-53; no fence, lease or freeze) and is
// resumable without a progress column: the registry's `dir_gen` is the last generation allocated, and its `bump:<g>`
// loss row is the bump's record. A generation with no row, or a row without `deployed_at`, is a bump a crashed run left:
// a re-run finishes it (the loss, the root's copy, the deploy) instead of allocating another. Every step is idempotent
// (the allocator keys on the cause, the root merges by cause, the deploy re-sends the registry's secrets), and the
// deploy, which resets every Durable Object, is left out when the crashed run had finished it (#368).

import { DIR_W_FLOOR_S } from "@freecorps/ember-server";
import { D1_NOW_MS, DirectoryLock, readDirectoryEnv, type RegistryBatch, type RegistryExec } from "./directory-registry.ts";
import { directoryStatus } from "./directory.ts";
import { allocateLoss, lacking, lossInsert, scopeOf, syncRootLosses, windowOf, type ShedRecord } from "./directory-losses.ts";
import type { ReadVersionDirectory } from "./deploy/directory.ts";
import { AdminApiError, adminRequest, type AdminTarget } from "./shards.ts";

/** One bucket of `GET /shards/buckets` (§6.2). */
export interface BucketStatus {
  b: number;
  rows: number;
  atGen: { gen: number; rows: number };
  legacy: number;
  bytes: number;
  shed: Array<ShedRecord & { gen: number; watchAt: number; startedAt: number }>;
}

/**
 * Reads `GET /shards/buckets` for `buckets` (pages of 64), passing `t0` when given (`ack-loss`'s progress read, which
 * restarts a watch that stopped before it, EE9). null: the runtime does not serve it (404, a runtime before level 30).
 * Throws when a bucket answers an error: a reader of shed records must never take a missing answer for no record.
 */
export async function readBuckets(admin: AdminTarget, buckets: readonly number[], t0: number | null = null): Promise<Map<number, BucketStatus> | null> {
  const out = new Map<number, BucketStatus>();
  const want = [...new Set(buckets)].sort((a, b) => a - b);
  for (let i = 0; i < want.length; ) {
    const from = want[i]!;
    const limit = Math.min(64, want[want.length - 1]! - from + 1);
    let page: { buckets: Array<BucketStatus | { b: number; error: string }> };
    try {
      page = await adminRequest(admin, "GET", `/api/_ember/shards/buckets?from=${from}&limit=${limit}${t0 !== null ? `&t0=${t0}` : ""}`);
    } catch (e) {
      if (e instanceof AdminApiError && e.status === 404) return null;
      throw e;
    }
    for (const x of page.buckets) {
      if ("error" in x) throw new Error(`bucket ${x.b} could not be read: ${x.error}`);
      out.set(x.b, x);
    }
    // Advance past what the runtime returned, not what was asked (its page may be shorter, Mira on #367); nothing at
    // or after `from` means past the layout's last bucket: those stay unread (a reader takes that as no record).
    const last = page.buckets.reduce((m, x) => Math.max(m, x.b), from - 1);
    if (last < from) break;
    while (i < want.length && want[i]! <= last) i++;
  }
  return out;
}

/** `ack-loss`'s progress read (§4.4): each scope bucket's shed record for generation `gen`, null without one. */
export async function shedRecords(admin: AdminTarget, o: { gen: number; scope: number[]; t0: number | null }): Promise<Map<number, ShedRecord | null> | null> {
  const all = await readBuckets(admin, o.scope, o.t0);
  if (!all) return null;
  return new Map(o.scope.map((b) => [b, all.get(b)?.shed.find((r) => r.gen === o.gen) ?? null]));
}

/** `EMBER_DIR_GEN`'s value after a bump: the CLI keeps it ≤ 1 KiB by coalescing per-bucket entries into `all` (§4.3). */
export const GEN_MAP_MAX = 1024;

/**
 * The map after a bump to generation `g` over `scope` (null: every bucket) with each scope bucket's window `w(b)` (s).
 * Entries of other buckets are kept. When the map would pass 1 KiB, every entry is coalesced into `all` at the
 * highest generation and window: buckets outside the scope then re-register once more than needed, never less.
 */
export function nextGenMap(prev: string | null, g: number, scope: readonly number[] | null, w: (b: number) => number): string {
  const old = (() => {
    try {
      return prev ? (JSON.parse(prev) as { all?: [number, number]; b?: Record<string, [number, number]> }) : {};
    } catch {
      return {};
    }
  })();
  const all: [number, number] | undefined = scope === null ? [g, w(-1)] : old.all;
  const b: Record<string, [number, number]> = scope === null ? {} : { ...(old.b ?? {}) };
  for (const x of scope ?? []) b[String(x)] = [g, w(x)];
  const map = { ...(all ? { all } : {}), ...(Object.keys(b).length ? { b } : {}) };
  const text = JSON.stringify(map);
  if (text.length <= GEN_MAP_MAX) return text;
  const pairs = [...(all ? [all] : []), ...Object.values(b)];
  return JSON.stringify({ all: [Math.max(...pairs.map((p) => p[0])), Math.max(...pairs.map((p) => p[1]))] });
}

export interface ReregisterDeps {
  exec: RegistryExec;
  project: string;
  env: string;
  admin: AdminTarget;
  /** The version deployed to 100% (null: a split) and the latest upload. */
  versions(): Promise<{ deployed: string | null; latest: string | null }>;
  /** What a version says of its directory, read from that version. */
  readVersion: ReadVersionDirectory;
  /** `ember deploy` under the lock `holder`, refused unless its bundle is `bundleHash` (K16); it re-sends the registry's secrets. */
  deployBump(o: { holder: string; bundleHash: string }): Promise<void>;
  /** Statements run in one D1 batch (one transaction): the generation and its loss (§4.3 step 2). */
  batch: RegistryBatch;
  log(line: string): void;
}

/**
 * `ember shards directory reregister [--bucket b]… --yes` (§4.3): under the registry lock, allocates generation
 * `g = dir_gen + 1` with each scope bucket's window W, records the loss `bump:<g>` (§4.4), sends it to the directory
 * root (which starts the occupancy rebuild of its scope, §4.5), deploys the deployed version's build again with the new
 * `EMBER_DIR_GEN` to 100% (every Durable Object resets and every WebSocket reconnects), then records the loss's
 * `deployed_at` (the version's `dir_deployments` time). Resumable: a re-run finishes a bump a crashed run left.
 */
export async function reregisterCommand(deps: ReregisterDeps, o: { yes?: boolean; buckets?: number[] }): Promise<{ gen: number; loss: number }> {
  const { exec, project, env, log } = deps;
  const where = `${project}/${env}`;
  const d0 = await readDirectoryEnv(exec, project, env);
  if (!d0 || d0.layout !== "buckets" || d0.n === null || !Number.isSafeInteger(d0.n) || d0.n < 1 || d0.incarnation === null) throw new Error(`${where} is not bucketed: there is no generation to bump (\`ember shards directory status\`)`);
  const n = d0.n;
  const asked = o.buckets?.length ? [...new Set(o.buckets)].sort((a, b) => a - b) : null;
  if (asked?.some((b) => !Number.isSafeInteger(b) || b < 0 || b >= n)) throw new Error(`--bucket takes bucket numbers 0..${n - 1}`);
  if (!o.yes) {
    throw new Error(
      `reregister bumps ${where}'s directory generation (${asked ? `buckets ${asked.join(", ")}` : "every bucket"}) and records a loss, then re-deploys the deployed version to 100% of traffic: every Durable Object resets and every WebSocket reconnects, and active shards re-register within their bucket's window. Re-run with --yes.`,
    );
  }
  // A resumable operation: a re-run takes over the lock a crashed run left (as 4b3-8), then finishes its bump.
  const lock = await DirectoryLock.acquire(exec, project, env, "reregister", { rerun: true });
  // Once a generation is allocated (or a crashed run's is being finished), a failure keeps the lock: `ember deploy`
  // refuses while it is held, so no deploy ships the new EMBER_DIR_GEN before its `bump:<g>` loss is recorded and
  // the bump finished (record before the observable step); a re-run takes the lock over and finishes it.
  let owed = false;
  try {
    const d = (await readDirectoryEnv(exec, project, env))!;
    const inc = d.incarnation!;
    const bumpRow = async (g: number) => (await exec("SELECT loss, scope, deployed_at FROM dir_losses WHERE project = ? AND env = ? AND incarnation = ? AND cause = ?", project, env, inc, `bump:${g}`))[0];
    let g = d.gen;
    let prior = g > 0 ? await bumpRow(g) : undefined;
    // A bump a crashed run left (its generation allocated, its loss unrecorded or undeployed) is owed from here on,
    // before any other check can fail: the lock is kept whatever fails next (gotcha 25).
    const resuming = g > 0 && (prior === undefined || prior.deployed_at === null);
    owed = resuming;
    const { deployed, latest } = await deps.versions();
    // A new bump re-deploys the version at 100%, which must be the latest upload. A resume does not ask that: the
    // crashed run's own deploy may have left a newer upload or a split, and `ember deploy` must not run before it.
    if (!resuming && (!deployed || deployed !== latest)) throw new Error(`${where}: the latest uploaded version is not the one deployed to 100% (a gradual split or a newer upload): deploy, then re-run`);
    const hashOf = async (sql: string, ...p: unknown[]) => {
      const v = (await exec(sql, ...p))[0]?.bundle_hash;
      return typeof v === "string" ? v : null;
    };
    // The build to deploy again (K16): the deployed version's; on a resume without one, the newest build this CLI recorded.
    const bundleHash =
      (deployed ? await hashOf("SELECT bundle_hash FROM deployments WHERE project = ? AND env = ? AND version_id = ? AND bundle_hash IS NOT NULL ORDER BY id DESC LIMIT 1", project, env, deployed) : null) ??
      (resuming ? await hashOf("SELECT bundle_hash FROM deployments WHERE project = ? AND env = ? AND bundle_hash IS NOT NULL ORDER BY id DESC LIMIT 1", project, env) : null);
    if (bundleHash === null) throw new Error(`${where}: the deployed version ${deployed ?? "(none at 100%)"} was not uploaded by this CLI, so its build cannot be re-deployed (K16); run \`ember deploy --env ${env}\` first, then re-run`);
    const status = await directoryStatus(deps.admin);
    if (!status || status.layout !== "buckets" || status.root !== "decided") throw new Error(`${where}: the directory root answered ${status ? `"${status.root}" (layout ${status.layout})` : "nothing"}; retry once it answers`);
    let scope: string;
    if (resuming) {
      // A bump a crashed run left: its scope is the loss's, else the map's entries at g.
      scope = prior ? String(prior.scope) : scopeOfMap(d.genMap, g);
      log(`${where}: resuming the bump to generation ${g} (scope ${scope})${asked ? "; the buckets asked now are ignored" : ""}`);
    } else {
      scope = asked ? asked.join(",") : "all";
      const w = await windows(deps, n, inc, asked ?? Array.from({ length: n }, (_, b) => b), d.genMap);
      const map = nextGenMap(d.genMap, g + 1, asked, w);
      // §4.3 step 2: the generation and its loss `bump:<g>` in one D1 batch (one transaction), the loss inserted only
      // under the generation this batch set and this run's lock: no state where EMBER_DIR_GEN carries g and no loss
      // records it, whatever happens to the lock afterwards (`migrate --unlock`, review A M2).
      const won = (await deps.batch([
        { sql: "UPDATE environments SET dir_gen = ?, dir_gen_map = ? WHERE project = ? AND env = ? AND dir_gen = ? AND dir_op = ? RETURNING 1 AS ok", params: [g + 1, map, project, env, g, lock.holder] },
        lossInsert({ project, env, incarnation: inc, cause: `bump:${g + 1}`, kind: "bump", scope, gen: g + 1, seed: status.losses?.since ?? 0, holder: lock.holder, atGen: g + 1 }),
      ]))[0]?.[0];
      if (!won) throw new Error(`${where}: the registry's generation moved, or the directory lock was broken meanwhile; nothing was bumped (re-run)`);
      owed = true;
      g += 1;
      prior = undefined;
      log(`${where}: generation ${g} allocated (scope ${scope}; EMBER_DIR_GEN ${map})`);
    }
    const loss = await allocateLoss(exec, { project, env, incarnation: inc, cause: `bump:${g}`, kind: "bump", scope, gen: g, seed: status.losses?.since ?? 0, holder: lock.holder });
    // The root's copy of the loss starts its occupancy rebuild (§4.3 step 3).
    await syncRootLosses({ exec, project, env, incarnation: inc, admin: deps.admin, log });
    log(`${where}: loss ${loss} (bump:${g}) recorded and sent to the directory root (its occupancy rebuild starts)`);
    // The crashed run may have died after its deploy: another one would reset every object and drop every WebSocket again.
    const isLive = resuming && deployed !== null && deployed === latest && (await deployedBump(deps, inc, n, { g, scope, version: deployed }));
    if (isLive) log(`${where}: version ${deployed} is live with generation ${g} already: not deployed again`);
    else await deps.deployBump({ holder: lock.holder, bundleHash });
    // Its deployment time: the deployed version's `dir_deployments` row (the holding period's anchor, §4.4), else D1's now.
    const v = (await deps.versions()).deployed;
    await exec(
      `UPDATE dir_losses SET deployed_at = COALESCE((SELECT MIN(at) FROM dir_deployments WHERE project = ? AND env = ? AND incarnation = ? AND version_id = ?), ${D1_NOW_MS}) WHERE project = ? AND env = ? AND incarnation = ? AND cause = ? AND deployed_at IS NULL`,
      project, env, inc, v ?? "", project, env, inc, `bump:${g}`,
    );
    // Deployed and stamped: the bump is finished, so a failure of the root's copy below no longer holds the lock; every
    // later `ack-loss` and `ember deploy` re-sends a row the root holds without its deployedAt (syncRootLosses).
    owed = false;
    const done = await bumpRow(g);
    try {
      await adminRequest(deps.admin, "POST", "/api/_ember/shards/losses", { record: { loss, cause: `bump:${g}`, kind: "bump", scope, gen: g, deployedAt: Number(done?.deployed_at) } });
    } catch (e) {
      log(`${where}: warning: the directory root did not take loss ${loss}'s deployment time (${e instanceof Error ? e.message : String(e)}); \`ack-loss\` and \`ember deploy\` re-send it`);
    }
    log(`${where}: generation ${g} deployed; acknowledge loss ${loss} with \`ember shards directory ack-loss ${loss}\` once active shards re-registered (\`ember shards directory status\` shows the progress)`);
    return { gen: g, loss };
  } catch (e) {
    if (owed) log(`${where}: the bump is unfinished; the directory lock stays held (\`ember deploy\` refuses meanwhile): re-run \`ember shards directory reregister --env ${env} --yes\` to finish it`);
    throw e;
  } finally {
    if (!owed) await lock.release().catch(() => {});
  }
}

/**
 * Whether the live `version` is the bump's own deploy: recorded as one to 100% after the generation was allocated, and
 * it says itself that it carries `g` for every bucket of the scope. Whatever cannot be read is a no: deployed again.
 */
async function deployedBump({ exec, project, env, readVersion }: ReregisterDeps, inc: string, n: number, o: { g: number; scope: string; version: string }): Promise<boolean> {
  const rows = await exec(
    "SELECT 1 AS x FROM dir_deployments d JOIN dir_losses l ON l.project = d.project AND l.env = d.env AND l.incarnation = d.incarnation WHERE d.project = ? AND d.env = ? AND d.incarnation = ? AND d.version_id = ? AND l.cause = ? AND d.at >= l.at LIMIT 1",
    project, env, inc, o.version, `bump:${o.g}`,
  );
  if (!rows.length) return false;
  const dir = await readVersion(o.version);
  return !("error" in dir) && dir.layout === "buckets" && dir.n === n && !lacking(dir, scopeOf(o, n), o.g).length;
}

/** The buckets a map gives generation `g` (`all` when its `all` entry does). */
function scopeOfMap(map: string | null, g: number): string {
  try {
    const m = map ? (JSON.parse(map) as { all?: [number, number]; b?: Record<string, [number, number]> }) : {};
    if (m.all?.[0] === g) return "all";
    const bs = Object.entries(m.b ?? {}).filter(([, v]) => v[0] === g).map(([k]) => Number(k)).sort((a, b) => a - b);
    return bs.length ? bs.join(",") : "all";
  } catch {
    return "all";
  }
}

/**
 * Each scope bucket's W in seconds (§4.3): `max(600, max(shards_b, D1 shard_buckets row of b, registry total / N) /
 * 100)`, never lower than its previous W. `shards_b` from `/shards/buckets` (its rows); the `shard_buckets` rows of the
 * current incarnation (§7.1: the buckets write them since slice 7a′1; an earlier incarnation's are another catalog);
 * the registry total counts the environment's D1 rows. `w(-1)` is the largest, for a bump of every bucket.
 */
async function windows(deps: ReregisterDeps, n: number, incarnation: string, scope: number[], prev: string | null): Promise<(b: number) => number> {
  const { exec, project, env } = deps;
  const rows = (await readBuckets(deps.admin, scope)) ?? new Map<number, BucketStatus>();
  const d1 = new Map<number, number>();
  for (const r of await exec("SELECT bucket, stats FROM shard_buckets WHERE project = ? AND env = ? AND incarnation = ?", project, env, incarnation).catch(() => [])) {
    try {
      const s = JSON.parse(String(r.stats)) as { shards?: unknown };
      if (Number.isSafeInteger(s.shards)) d1.set(Number(r.bucket), Number(s.shards));
    } catch {
      // A blob this CLI cannot read counts as none.
    }
  }
  const [t] = await exec("SELECT COUNT(*) AS n FROM shards WHERE project = ? AND env = ?", project, env).catch(() => [{ n: 0 }]);
  const perBucket = n > 0 ? Number(t?.n ?? 0) / n : 0;
  const before = windowOf(prev);
  const w = (b: number) => Math.max(DIR_W_FLOOR_S, Math.ceil(Math.max(rows.get(b)?.rows ?? 0, d1.get(b) ?? 0, perBucket) / 100), Math.floor(before(b) / 1000));
  const max = Math.max(...scope.map(w));
  return (b) => (b < 0 ? max : w(b));
}

/**
 * `ember shards directory status`'s bump progress (§4.3, slice 6a′): per scope bucket of each unacknowledged `bump:`
 * loss, the rows at or above its generation and still legacy against the total, and its shed record. The read is the
 * one `/shards/buckets` makes (it starts the watch of a scope bucket holding no record, DD9). Empty: no such loss.
 */
export async function bumpProgress(admin: AdminTarget, s: { n: number | null; losses?: { acked: number; rows: Array<{ loss: number; cause: string; scope: string; gen: number | null }> } | null }): Promise<string[]> {
  const acked = s.losses?.acked ?? 0;
  const open = (s.losses?.rows ?? []).filter((r) => r.cause.startsWith("bump:") && r.loss > acked && r.gen !== null);
  if (!open.length || s.n === null) return [];
  const n = s.n;
  const scopes = open.map((r) => (r.scope === "all" ? Array.from({ length: n }, (_, b) => b) : r.scope.split(",").map(Number)));
  const all = await readBuckets(admin, scopes.flat());
  if (!all) return ["bump        the runtime does not report bucket progress (a runtime before admin API level 30)"];
  const iso = (ms: number) => new Date(ms).toISOString();
  return open.flatMap((r, i) => [
    `bump        loss ${r.loss} (generation ${r.gen}, scope ${r.scope}):`,
    ...scopes[i]!.map((b) => {
      const x = all.get(b);
      // A bucket the runtime did not return (its layout's `n` differs from the root's): said, not a TypeError.
      if (!x) return `  bucket ${b}: not reported by the runtime (its layout has fewer buckets than the directory root's n = ${n})`;
      const shed = x.shed.find((y) => y.gen === r.gen);
      return `  bucket ${b}: ${x.atGen.rows}/${x.rows} rows at generation ≥ ${x.atGen.gen}, ${x.legacy} legacy; ${shed ? `shed record n = ${shed.n}, last ${iso(shed.lastAt)}, watch ${shed.watch}` : "no shed record"}`;
    }),
  ]);
}
