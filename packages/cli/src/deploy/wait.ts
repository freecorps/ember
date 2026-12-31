// `ember deploy --wait`: polls `GET /api/_ember/status` (admin token) for a sample of shards until each one runs
// the new code and schema with no index still backfilling, and fails loudly when a shard refused the migration.
//
// Waking a shard is what migrates it (PLAN §11 step 5), so the poll itself drives the sample. Shards not in the
// sample migrate when they next wake.

import { apiUrl, checkCredentialUrl } from "../secure-url.ts";
import { directFetch, Redirected } from "../direct-fetch.ts";

/** `ShardStatus` of `@freecorps/ember-runtime` (redeclared: the CLI does not typecheck against workers types). */
export interface ShardStatus {
  shard: string;
  expectedVersion: string;
  /** Id of the Worker version whose code this shard runs. Absent on older runtimes. */
  codeVersion?: string;
  schemaVersion: string | null;
  ready: boolean;
  staged: Array<{ table: string; index: string; kind: string; cursor: number; until: number }>;
  migrationError: { at: number; fromVersion: string | null; toVersion: string; code: string; message: string } | null;
  lastMigrationError: ShardStatus["migrationError"];
  version: number;
  databaseSize: number;
}
type StatusResponse = { ok: true; expectedVersion: string; codeVersion?: string; shards: ShardStatus[]; /** Names that it did not open: no such shard, of a kind that the app does not declare (admin level 54). */ unknown?: string[] };

export class MigrationRefusedError extends Error {
  override readonly name = "MigrationRefusedError";
  readonly shards: ShardStatus[];
  constructor(shards: ShardStatus[]) {
    super(
      `Schema migration refused on ${shards.length} shard(s); they keep the old schema and reject requests until a fixed deploy:\n` +
        shards.map((s) => `  ${s.shard}: ${s.migrationError?.code}: ${s.migrationError?.message.split("\n").join("\n    ")}`).join("\n"),
    );
    this.shards = shards;
  }
}

export interface WaitOptions {
  /** Deployment base URL (workers.dev or custom domain). */
  url: string;
  adminToken: string;
  /** Shards to check; `global:main` is always included. */
  shards?: string[];
  /** `--unlisted`: they exist, whatever the runtime's catalog says. */
  unlisted?: boolean;
  /** Schema version of this deploy. */
  expectedVersion: string;
  /**
   * The Worker version of this deploy (#1142): a deploy that changes no table has the schema of the one before it, whose code then looks
   * ready. Null: its id could not be read. `later`: the versions uploaded after it, which have its code or a newer one (a secret written
   * since, such as the deploy's own JWKS, makes a version). Asked at most once a poll, when another version answers, and for `withinMs`.
   */
  code?: { version: string | null; later: (withinMs: number) => Promise<ReadonlySet<string>> };
  timeoutMs?: number;
  intervalMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  now?: () => number;
}

const describe = (s: ShardStatus) =>
  s.ready
    ? "ready"
    : s.schemaVersion !== s.expectedVersion
      ? `schema ${s.schemaVersion?.slice(0, 12) ?? "none"} → ${s.expectedVersion.slice(0, 12)}`
      : `backfilling ${s.staged.map((i) => `${i.table}.${i.index} (${Math.max(0, i.until - i.cursor)} rows left)`).join(", ")}`;

/** How long one question about the versions may take, its retries included: the next poll asks again. */
const LATER_MS = 15_000;
/** The longest time a timer takes: a longer one (`--wait-timeout` of 25 days) ends at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export async function waitForShards(o: WaitOptions): Promise<ShardStatus[]> {
  const doFetch = directFetch(o.fetch);
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const log = o.log ?? ((l: string) => console.log(l));
  const now = o.now ?? Date.now;
  const shards = [...new Set(["global:main", ...(o.shards ?? [])])];
  const deadline = now() + (o.timeoutMs ?? 5 * 60_000);
  const left = () => Math.ceil(deadline - now());
  const qs = new URLSearchParams(shards.map((s) => ["shard", s]));
  const endpoint = apiUrl(checkCredentialUrl(o.url), `/api/_ember/status?${qs}`, o.unlisted).href;
  const current = new Set(o.code?.version ? [o.code.version] : []);
  let askedLater = false;
  const isCurrent = async (version: string) => {
    if (!current.has(version) && !askedLater && left() > 0) {
      askedLater = true;
      for (const id of await o.code!.later(Math.min(LATER_MS, left())).catch(() => [])) current.add(id);
    }
    return current.has(version);
  };
  let last = "";
  let lastShards = "";
  for (;;) {
    let line: string;
    askedLater = false;
    try {
      const res = await doFetch(endpoint, { headers: { authorization: `Bearer ${o.adminToken}` }, signal: AbortSignal.timeout(Math.min(Math.max(1, left()), MAX_TIMER_MS)) });
      const body = (await res.json().catch(() => null)) as (StatusResponse & { error?: { code: string; message: string } }) | null;
      if (res.status === 403 && body?.error?.code === "admin_disabled")
        throw new Error("The Worker has no EMBER_ADMIN_TOKEN: deploy with EMBER_ADMIN_TOKEN set (it is uploaded as a secret) or set the secret by hand.");
      if (res.status === 401) throw new Error("The Worker rejected the admin token (EMBER_ADMIN_TOKEN differs from the deployed secret).");
      if (!res.ok || !body?.ok) {
        line = `status endpoint answered HTTP ${res.status}; retrying`;
      } else if (body.expectedVersion !== o.expectedVersion) {
        // The previous version still serves this request (propagation, or a gradual split).
        line = `waiting for the new version to serve requests (schema ${body.expectedVersion.slice(0, 12)} still live)`;
      } else if (o.code && body.codeVersion && !(await isCurrent(body.codeVersion))) {
        line = `waiting for the new version to serve requests (version ${body.codeVersion.slice(0, 8)} still live)`;
      } else {
        // Of a runtime that says nothing of its code, only the schema is compared. A Worker that does say it is the new one: a shard
        // that does not is behind it, on an older runtime.
        const behind = new Set<ShardStatus>();
        if (o.code && body.codeVersion) for (const s of body.shards) if (!s.codeVersion || !(await isCurrent(s.codeVersion))) behind.add(s);
        const say = (s: ShardStatus) => `${s.shard}: ${behind.has(s) ? `still runs the code of ${s.codeVersion ? `version ${s.codeVersion.slice(0, 8)}` : "an older version"}` : describe(s)}`;
        // What an older version refused says nothing of this one.
        const refused = body.shards.filter((s) => s.migrationError && !behind.has(s));
        if (refused.length) throw new MigrationRefusedError(refused);
        if (!behind.size && body.shards.every((s) => s.ready) && left() > 0) {
          log(`  shards ready: ${body.shards.map((s) => s.shard).join(", ")}`);
          if (body.unknown?.length) log(`  not checked, not in the environment's shard catalog and of a kind that the app does not declare: ${body.unknown.join(", ")} (--unlisted asks them all the same)`);
          return body.shards;
        }
        line = lastShards = body.shards.map(say).join("; ");
      }
    } catch (e) {
      if (e instanceof MigrationRefusedError || e instanceof Redirected || (e instanceof Error && /EMBER_ADMIN_TOKEN/.test(e.message))) throw e;
      line = `status endpoint unreachable (${(e as Error).message}); retrying`;
    }
    if (line !== last) log(`  ${line}`);
    last = line;
    if (left() > 0) await sleep(Math.min(o.intervalMs ?? 2000, left()));
    if (left() <= 0) throw new Error(`Timed out waiting for shards (${shards.join(", ")}): ${lastShards || line}`);
  }
}
