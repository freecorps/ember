// `.replicated()` tables' pull layout in `ember deploy` (#220 slice 3, docs/design/replicated-snapshots.md §11, D-73):
// the R2 bucket `ember-<project>-<env>-replicas` (binding `EMBER_REPLICAS`) and the var `EMBER_REPLICAS_LAYOUT`, the
// decision a deploy makes about them, and the layout floor (§11.2). The registry keeps the layout in
// `environments.rep_layout` (written once the deploy that carried `pull` is recorded, never cleared by a deploy) and,
// per deploy, whether its schema had `.replicated()` tables (`deployments.replicated`). An existing environment moves
// only through `ember replicas migrate` (replicas-migrate.ts), whose step-4 deploy carries `migrating`.
import { isReplicaKey } from "@freecorps/ember-server";
import { CloudflareApiError, listed, type CfClient, type CfResponse } from "./cf.ts";
import { isConflict } from "./files.ts";
import { apiUrl, checkCredentialUrl } from "../secure-url.ts";
import { directFetch, Redirected } from "../direct-fetch.ts";

export const REPLICAS_BINDING = "EMBER_REPLICAS";
export const REPLICAS_LAYOUT_VAR = "EMBER_REPLICAS_LAYOUT";
export const replicasBucketName = (project: string, env: string) => `ember-${project}-${env}-replicas`;
/** `ember.json` vars may not take these names: the deploy sets both (and the runtime hides both from `ctx.env`). */
export const isReplicasReserved = (name: string) => name === REPLICAS_BINDING || name === REPLICAS_LAYOUT_VAR;

/** The layout a deploy sends: `pull`, `migrating` (migrate's step 4: the publisher beside push), or none (push). */
export type ReplicasLayout = "pull" | "migrating" | null;

/** What the deploy knows about the environment's replicated tables before it uploads. */
export interface ReplicasFacts {
  /** This deploy's schema has `.replicated()` tables. */
  schemaReplicated: boolean;
  /** `environments.rep_layout`: the layout this environment committed (the floor). */
  registryLayout: "pull" | null;
  /** The bundled runtime knows the pull layout (`WorkerBuild.replicasLayout`). */
  runtimeSupports: boolean;
  /** `ember replicas migrate`'s step-4 deploy: `migrating`; its abort: push (`null`). Absent: an ordinary deploy. */
  migrate?: { layout: "migrating" | null };
  /**
   * Whether an earlier deploy of this environment had `.replicated()` tables (`deployments.replicated`): true when one
   * did, false when every recorded deploy said no (or none was ever recorded and the Worker does not exist), null when
   * some deploy did not record it (an older CLI) or none is recorded for an existing Worker.
   */
  previous: boolean | null;
  /**
   * `global:main`'s admin status (`GET /api/_ember/replicas?source=global:main`), read when the registry cannot tell:
   * `enabled` (its deployed schema has replicated tables) and the publisher's layout. Null: not read or unreadable.
   */
  status: { enabled: boolean; layout: string | null } | null;
  /** The Worker exists (the fallback when nothing else tells: a Worker-creating deploy is a new environment). */
  workerExists: boolean;
}

/** `fresh`: a new environment (D-73 Q3), the one case that may fall back to push without R2. `reason` is prose. */
export type ReplicasDecision = { layout: ReplicasLayout; reason: string; note?: string; fresh?: true };

/** A deploy the layout floor refuses (§11.2): nothing was uploaded. */
export class ReplicasFloorError extends Error {
  override name = "ReplicasFloorError";
}

/**
 * The layout this deploy sends (D-73, Q3 as approved): the floor first (a committed `pull` stays `pull`, and a runtime
 * without the layout is refused); migrate's own deploys next; then a schema without replicated tables sends nothing,
 * and a schema with them goes `pull` only on a **new** environment, one with no replicated table deployed yet. Any
 * other environment stays on push, with the note to run `ember replicas migrate`.
 */
export function decideReplicasLayout(f: ReplicasFacts, env: string): ReplicasDecision {
  const committed = f.registryLayout === "pull" || f.status?.layout === "pull";
  if (committed) {
    if (!f.runtimeSupports) throw new ReplicasFloorError(`${env} runs .replicated() tables in the pull layout, and the runtime this deploy bundles predates it (no pull support): upgrade @freecorps/ember-runtime (the layout floor, docs/design/replicated-snapshots.md §11.2); nothing was uploaded`);
    if (f.migrate) throw new ReplicasFloorError(`${env}: the pull layout is committed; ember replicas migrate has nothing to deploy`);
    return { layout: "pull", reason: f.registryLayout === "pull" ? "committed (registry)" : "committed (global:main reports it)" };
  }
  if (f.migrate) {
    if (f.migrate.layout === "migrating" && !f.runtimeSupports) throw new ReplicasFloorError(`${env}: the runtime this deploy bundles has no pull support; upgrade @freecorps/ember-runtime before ember replicas migrate`);
    return { layout: f.migrate.layout, reason: f.migrate.layout ? "ember replicas migrate, step 4" : "ember replicas migrate --abort" };
  }
  if (!f.schemaReplicated) return { layout: null, reason: "no .replicated() tables" };
  if (!f.runtimeSupports) return { layout: null, reason: "push", note: "the bundled runtime predates the pull layout: .replicated() tables stay on push" };
  const fresh = f.previous === false || f.status?.enabled === false || (f.previous === null && f.status === null && !f.workerExists);
  if (fresh) return { layout: "pull", fresh: true, reason: f.previous === false ? "new environment (no replicated table deployed: registry)" : f.status?.enabled === false ? "new environment (global:main has no replicated table)" : "new environment (a Worker-creating deploy)" };
  const known = f.previous === true || f.status?.enabled === true;
  return {
    layout: null,
    reason: "push",
    note: `.replicated() tables stay on push in ${env}${known ? "" : " (whether any was deployed before could not be told: the registry did not record it and global:main's status was not read)"}; move them to the pull layout with \`ember replicas migrate --env ${env} --yes\``,
  };
}

/**
 * Ensures the bucket exists (idempotent). `unavailable`: the account cannot create it (R2 not enabled, the token lacks
 * R2): the caller decides (a new environment stays on push with a warning; a committed one fails).
 */
export async function ensureReplicasBucket(client: CfClient, bucket: string): Promise<"exists" | "created" | { unavailable: string }> {
  const head = await client.request("GET", `/r2/buckets/${bucket}`);
  if (head.success) return "exists";
  try {
    await client.call("POST", "/r2/buckets", { name: bucket });
    return "created";
  } catch (e) {
    if (isConflict(e)) return "exists";
    if (e instanceof CloudflareApiError) return { unavailable: e.message };
    throw e;
  }
}

/** Objects of one listing, and keys of one bulk delete: the most the API takes. */
const OBJECTS_PAGE = 1000;
/** Between two of these calls: with their own time, below the API's 1,200 requests in 5 minutes for a whole account. */
const OBJECTS_PAUSE_MS = 250;

const said = (r: CfResponse) => r.errors.map((e) => e.message).join("; ") || String(r.status);

/**
 * Empties and deletes a replicas bucket (`ember destroy`, #375: R2 deletes no bucket that holds an object). Its name proves nothing:
 * `ember-<project>-<env>-replicas` is also the files bucket of an environment `<env>-replicas` (or of a project `<project>-<env>`). So it is
 * kept whole when the Worker of that name binds it, or when one object of it, on any page, is not the replicated tables' (`isReplicaKey`): all
 * is listed before the first delete, and only what was listed is deleted, by name. The head goes first, so none ever names an object that is
 * gone. Whatever stops it leaves a bucket that the same call, made again, goes on with. `kept` is the whole warning.
 */
export async function deleteReplicasBucket(client: CfClient, bucket: string, again: string, log: (line: string) => void): Promise<"absent" | "deleted" | { kept: string }> {
  const kept = (why: string, then: string) => ({ kept: `bucket ${bucket} was kept (${why}): ${then}` });
  const of = `/r2/buckets/${bucket}/objects`;
  const keys: string[] = [];
  let gone = 0;
  let refused = "";
  try {
    const s = await client.request<{ bindings?: Array<{ type: string; bucket_name?: string }> }>("GET", `/workers/scripts/${bucket}/settings`);
    if (s.success ? !Array.isArray(s.result?.bindings) : s.status !== 404 && !s.errors.some((e) => e.code === 10007)) {
      return kept(`whether the Worker ${bucket} uses it could not be read${s.success ? "" : `: ${said(s)}`}, so nothing in it was deleted`, again);
    }
    if (s.success && s.result.bindings!.some((b) => b.type === "r2_bucket" && b.bucket_name === bucket)) {
      return kept(`the Worker ${bucket}, which is another environment's, uses it`, "it goes with that environment");
    }

    const cursors = new Set<string>();
    for (let cursor: string | undefined; ; ) {
      const path = `${of}?per_page=${OBJECTS_PAGE}${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
      const r = await client.request<Array<{ key: string }>>("GET", path);
      if (r.status === 404 && cursor === undefined) return "absent";
      if (!r.success) return kept(`its objects could not be listed: ${said(r)}`, again);
      const page = listed(r.result, `GET ${path}`);
      for (const { key } of page) {
        if (typeof key !== "string" || !isReplicaKey(key)) {
          return kept(`it holds ${JSON.stringify(key)}, which is not an object of the replicated tables, so nothing in it was deleted`, "if nothing else uses it, empty it, then delete it");
        }
        keys.push(key);
      }
      const { cursor: next, is_truncated: more } = r.resultInfo ?? {};
      if (more === false || (more === undefined && !next && page.length < OBJECTS_PAGE)) break;
      if (!next || cursors.has(next)) return kept("the list of its objects has no end that can be told, so nothing in it was deleted", again);
      cursors.add((cursor = next));
      await client.sleep(OBJECTS_PAUSE_MS);
    }

    if (keys.length) log(`  emptying bucket ${bucket} (${keys.length} object${keys.length === 1 ? "" : "s"} of the replicated tables)`);
    const head = keys.findIndex((k) => k.endsWith("/head.json"));
    if (head > 0) keys.unshift(...keys.splice(head, 1));
    for (let i = 0; i < keys.length; i += OBJECTS_PAGE) {
      if (i) await client.sleep(OBJECTS_PAUSE_MS);
      const batch = keys.slice(i, i + OBJECTS_PAGE);
      const r = await client.request("DELETE", of, batch);
      // 200 without success: one error for each key that stays, or that is gone already (a call made again); the others are deleted.
      if (!r.success && r.status !== 200) return kept(`${gone} of its ${keys.length} objects were deleted, then: ${said(r)}`, again);
      const stay = r.errors.filter((e) => e.code !== 10007);
      gone += batch.length - stay.length;
      if (stay[0]) refused = `; an object was not deleted: ${stay[0].message}`;
    }
    const r = await client.request("DELETE", `/r2/buckets/${bucket}`);
    if (r.success) return "deleted";
    if (r.status === 404) return keys.length ? "deleted" : "absent";
    return kept(`${said(r)}${refused}`, again);
  } catch (e) {
    return kept(`${gone ? `${gone} of its ${keys.length} objects were deleted, then: ` : ""}${(e as Error).message}`, again);
  }
}

/** `environments.rep_layout`, null when absent (older registry or never committed). */
export async function readReplicasLayout(exec: (sql: string, ...p: unknown[]) => Promise<Array<Record<string, unknown>>>, project: string, env: string): Promise<"pull" | null> {
  try {
    const r = await exec("SELECT rep_layout FROM environments WHERE project = ? AND env = ?", project, env);
    return r[0]?.rep_layout === "pull" ? "pull" : null;
  } catch (e) {
    if (/no such column: rep_layout/.test((e as Error).message)) return null;
    throw e;
  }
}

/**
 * The step `environments.rep_migrate` records (`ember replicas migrate`), null when none is on record. The deploy reads
 * global:main's status while a run has not finished (`done`, `aborted`): the registry's `rep_layout` (written before
 * the resume, review A-M2) cannot tell whether the resume committed, so only the runtime's answer can.
 */
export async function readMigrationStep(exec: (sql: string, ...p: unknown[]) => Promise<Array<Record<string, unknown>>>, project: string, env: string): Promise<string | null> {
  let raw: unknown;
  try {
    raw = (await exec("SELECT rep_migrate FROM environments WHERE project = ? AND env = ?", project, env))[0]?.rep_migrate;
  } catch (e) {
    if (/no such column: rep_migrate/.test((e as Error).message)) return null;
    throw e;
  }
  if (typeof raw !== "string") return null;
  const step = (JSON.parse(raw) as { step?: unknown }).step;
  return typeof step === "string" ? step : "unknown";
}

/** `deployments.replicated` over this environment's recorded deploys (`ReplicasFacts.previous`). */
export async function readPreviousReplicated(exec: (sql: string, ...p: unknown[]) => Promise<Array<Record<string, unknown>>>, project: string, env: string, workerExists: boolean): Promise<boolean | null> {
  let rows: Array<Record<string, unknown>>;
  try {
    rows = await exec("SELECT COUNT(*) AS n, SUM(replicated = 1) AS yes, SUM(replicated IS NULL) AS unknown FROM deployments WHERE project = ? AND env = ?", project, env);
  } catch (e) {
    if (/no such column: replicated|no such table: deployments/.test((e as Error).message)) return workerExists ? null : false;
    throw e;
  }
  const n = Number(rows[0]?.n ?? 0);
  if (Number(rows[0]?.yes ?? 0) > 0) return true;
  if (n === 0) return workerExists ? null : false;
  return Number(rows[0]?.unknown ?? 0) > 0 ? null : false;
}

/**
 * `global:main`'s replicated status through the admin API (`ReplicasFacts.status`); null when it cannot be read, but a
 * redirect throws: the deploy would decide the layout without the environment's own answer. The
 * token goes only to a URL `checkCredentialUrl` accepts (it throws otherwise, before any request).
 */
export async function readReplicasStatus(o: { url: string; adminToken: string; env: string; fetch?: typeof fetch }): Promise<ReplicasFacts["status"]> {
  const url = apiUrl(checkCredentialUrl(o.url), "/api/_ember/replicas?source=global:main");
  try {
    const res = await directFetch(o.fetch)(url, { headers: { authorization: `Bearer ${o.adminToken}`, "x-ember-env": o.env } });
    if (!res.ok) return null;
    const b = (await res.json()) as { sources?: Record<string, { enabled?: unknown; publish?: { layout?: unknown } }> };
    const s = b.sources?.["global:main"];
    if (!s) return null;
    // `enabled: false` only when the deployed schema has no replicated table.
    return { enabled: s.enabled !== false, layout: typeof s.publish?.layout === "string" ? s.publish.layout : null };
  } catch (e) {
    if (e instanceof Redirected) throw e;
    return null;
  }
}

/**
 * The migration's pause as `GET /api/_ember/replicas/migration` reports it, null when absent or unreadable (a redirect throws). The deploy
 * reads it after a migration ended (`done`, `aborted`): a restore of global:main into the migration's window brings the
 * pause back, which nothing else surfaces (review A-m6).
 */
export async function readReplicasPause(o: { url: string; adminToken: string; env: string; fetch?: typeof fetch }): Promise<{ at: number; refused: number } | null> {
  const url = apiUrl(checkCredentialUrl(o.url), "/api/_ember/replicas/migration");
  try {
    const res = await directFetch(o.fetch)(url, { headers: { authorization: `Bearer ${o.adminToken}`, "x-ember-env": o.env } });
    if (!res.ok) return null;
    const p = ((await res.json()) as { paused?: unknown }).paused;
    return p && typeof p === "object" && typeof (p as { at?: unknown }).at === "number" ? { at: (p as { at: number }).at, refused: Number((p as { refused?: unknown }).refused ?? 0) } : null;
  } catch (e) {
    if (e instanceof Redirected) throw e;
    return null;
  }
}
