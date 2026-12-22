// Whole-catalog loads (#218 slice 3, docs/design/catalog.md §6.2): the shard list every `--all` command acts on
// (`restore --all`, `migrations --all`, `e2ee migrate|status|pause|resume|cancel --all`, `export --all`, `deploy
// --preflight` and the #203 guard), in both layouts: `global:main` ∪ the registry's D1 `shards` rows ∪ the runtime's
// `GET /api/_ember/shards?kinds=all` stream. D1 is read in keyset pages on its primary key, never in one query, keeping
// only rows reported since the environment's Worker instance (`environments.instance_at`, 0 unless a recreation was
// confirmed) and dropping sentinels (rows with invalid names, which make older CLIs fail closed, §7.3). Against a
// runtime without `shards-kinds-all` the runtime adds nothing: D1 only, today's read.

import { compareCodePoints } from "@freecorps/ember-server";
import { directoryShards, LOSSES_FEATURE } from "./deploy/preflight.ts";
import { adminFetch, type AdminTarget } from "./shards.ts";

/** The admin feature of `GET /api/_ember/shards?kinds=all` (level 23). */
export const KINDS_ALL_FEATURE = "shards-kinds-all";
/** D1 rows per keyset page. */
export const D1_PAGE = 10_000;

/** A shard name as every runtime endpoint accepts it (the runtime's `isValidShardName`): sentinels fail it. */
const SHARD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}:[^\s]{1,190}$/;
export const isShardName = (s: string): boolean => SHARD_NAME.test(s);

type Exec = (sql: string, ...params: unknown[]) => Promise<Array<Record<string, unknown>>>;

/** `environments.instance_at` (ms, D1-stamped), 0 when unset or when the registry predates the column. */
async function instanceAt(exec: Exec, project: string, env: string): Promise<number> {
  try {
    const [row] = await exec("SELECT instance_at FROM environments WHERE project = ? AND env = ?", project, env);
    return Number(row?.instance_at ?? 0) || 0;
  } catch (e) {
    if (/no such (column|table)/i.test(String((e as Error)?.message ?? e))) return 0;
    throw new Error(`the registry's environments.instance_at could not be read (${String((e as Error)?.message ?? e)})`, { cause: e });
  }
}

/** The registry's shards of an environment, by keyset pages (`shard > ? ORDER BY shard LIMIT 10000`), sentinels dropped. */
export async function registryShards(exec: Exec, project: string, env: string, o: { pageSize?: number } = {}): Promise<string[]> {
  const since = await instanceAt(exec, project, env);
  const size = o.pageSize ?? D1_PAGE;
  const out: string[] = [];
  for (let after = ""; ; ) {
    const rows = await exec(
      `SELECT shard FROM shards WHERE project = ? AND env = ? AND shard > ?${since ? " AND reported_at >= ?" : ""} ORDER BY shard LIMIT ?`,
      ...[project, env, after, ...(since ? [since] : []), size],
    );
    for (const r of rows) if (isShardName(String(r.shard))) out.push(String(r.shard));
    if (rows.length < size) return out;
    const last = String(rows.at(-1)!.shard);
    // SQLite's BINARY collation is UTF-8 byte order, which is code-point order (compareCodePoints), not JS `<` (UTF-16).
    if (compareCodePoints(last, after) <= 0) throw new Error("the registry's shard list did not advance");
    after = last;
  }
}

/** The admin features of the runtime at `t` ([] for a runtime without the capabilities endpoint). */
export async function runtimeFeatures(t: AdminTarget): Promise<string[]> {
  const { res, text } = await adminFetch(t, "GET", "/api/_ember/capabilities");
  if (res.status === 404) return [];
  const body = ((): { ok?: unknown; features?: unknown } | null => {
    try {
      return JSON.parse(text) as { ok?: unknown; features?: unknown } | null;
    } catch {
      return null;
    }
  })();
  if (!res.ok || !body?.ok) throw new Error(`GET /api/_ember/capabilities answered HTTP ${res.status}: the shard catalog cannot be listed`);
  return Array.isArray(body.features) ? body.features.filter((f): f is string => typeof f === "string") : [];
}

/** The runtime's whole catalog (`kinds=all`, both layouts); throws when the runtime does not serve it or cannot answer. */
export async function runtimeCatalog(t: AdminTarget): Promise<string[]> {
  if (!(await runtimeFeatures(t)).includes(KINDS_ALL_FEATURE)) throw new Error(`the runtime does not serve ${KINDS_ALL_FEATURE}`);
  return directoryShards({ ...t, kindsAll: true });
}

/**
 * The whole catalog of an environment (§6.2): `global:main` first, always (whether or not a source lists it: every
 * environment has it), then the union of the registry's rows and the runtime's `kinds=all` stream (when it has the
 * feature), without duplicates, in shard order. Throws when a source cannot be read: an `--all` command never acts on a
 * partial list. `runtimeFallback` (recovery only: `restore --all --discard-newer`, whose shards may be runtime-ahead
 * after a rollback, so `global:main` refuses the catalog read): a runtime that cannot be read is reported to it and the
 * load goes on with the registry's rows, today's list; the registry must still be readable. `onLossy`: a catalog with an
 * unacknowledged loss (§4.4) is read all the same, and this is told that the list may miss shards.
 */
export async function wholeCatalog(o: { exec: Exec; project: string; env: string; target: AdminTarget; pageSize?: number; runtimeFallback?: (why: string) => void; onLossy?: () => void }): Promise<string[]> {
  const runtime = async (): Promise<string[]> => {
    const features = await runtimeFeatures(o.target);
    return features.includes(KINDS_ALL_FEATURE) ? directoryShards({ ...o.target, kindsAll: true, ...(o.onLossy && features.includes(LOSSES_FEATURE) ? { onLossy: o.onLossy } : {}) }) : [];
  };
  const [d1, dir] = await Promise.all([
    registryShards(o.exec, o.project, o.env, o.pageSize ? { pageSize: o.pageSize } : {}),
    o.runtimeFallback
      ? runtime().catch((e: unknown) => {
          o.runtimeFallback!(`the runtime's shard catalog could not be read (${String((e as Error)?.message ?? e)}); only the registry's shards are listed`);
          return [];
        })
      : runtime(),
  ]);
  const rest = [...new Set([...d1, ...dir])].filter((s) => s !== "global:main" && isShardName(s)).sort(compareCodePoints);
  return ["global:main", ...rest];
}
