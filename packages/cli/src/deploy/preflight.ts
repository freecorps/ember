// `ember deploy --preflight`: before anything is uploaded, ask each live shard what its migration planner would do
// with the schema about to be deployed (`POST /api/_ember/preflight`, contracts.md "Deploy"). The plan runs in the
// shard, with the deployed runtime's planner and index kinds, against the shard's data, in a transaction that is
// rolled back: nothing is written. Exit 1 when any shard would refuse the schema or could not be checked, or when the
// schema is a rollback (schema-history.ts) without --allow-schema-rollback, as the deploy itself would stop.

import { DirectoryMismatchError, directoryStatus, OCCUPANCY_CHECK_FEATURE, OCCUPANCY_TIMEOUT_MS, occupancyCheck } from "../directory.ts";
import { apiUrl, checkCredentialUrl } from "../secure-url.ts";
import { checkSchemaHistory, schemaHistoryWarning, schemaRollbackLines, type DeployHistoryRow, type SchemaHistoryCheck } from "./schema-history.ts";
import { directFetch } from "../direct-fetch.ts";

export type PreflightStep = { op: string; table: string; field?: string; index?: string; kind?: string; staged?: boolean; reason?: string; e2ee?: string; archive?: boolean };

export type PreflightResult =
  | {
      status: "ok" | "refused";
      fromVersion: string | null;
      toVersion: string;
      changed: boolean;
      steps: PreflightStep[];
      staged: Array<{ table: string; index: string; kind: string }>;
      conversions: Array<{ table: string; skipped?: string }>;
    }
  | { status: "unchecked"; code: string; message: string };

/** One shard's answer (`ShardPreflight` of the runtime, plus what the Worker adds). */
export type ShardPreflight = {
  shard: string;
  schemaVersion: string | null;
  refused: { code: string; message: string } | null;
  result: PreflightResult;
  runtime: string | null;
  deployedVersion: string;
};

export type PreflightOutcome =
  | { shard: string; state: "ok" | "refused" | "unchecked"; answer: ShardPreflight }
  | { shard: string; state: "error"; error: string };

export type PreflightReport = {
  /** The deployed runtime has no preflight endpoint: nothing was checked. */
  tooOld?: { level: number };
  outcomes: PreflightOutcome[];
  /** The schema rollback check against the registry's deploy history (absent without `history`). */
  schemaHistory?: SchemaHistoryCheck;
  /** 0 only when every shard was checked and none would refuse, and the schema is no unallowed rollback. */
  exitCode: 0 | 1;
};

export interface PreflightOptions {
  /** Deployment base URL. */
  url: string;
  /**
   * The registry's loss counters of a bucketed environment (#218 slice 5a′), merged with the root's in the guard's
   * catalog gaps: a loss the root has not been sent yet still counts (review A on #365, m3). Null: none to merge.
   */
  registryLosses?: () => Promise<{ since: number; acked: number; quarantined?: readonly string[] } | null>;
  adminToken: string;
  /** The schema manifest about to be deployed (`ember codegen`). */
  schema: { version: string };
  /** Only these shards (`--shard`); default: every shard of `catalog`. `global:main` is always checked. */
  shards?: string[];
  /** `--unlisted`: `shards` exist, whatever a catalog says. */
  unlisted?: boolean;
  /** The registry's shard catalog for this environment (undefined: none, e.g. a `--url` without `--env`). */
  catalog?: () => Promise<string[]>;
  /** The registry's deploy history for this environment (undefined: none, e.g. a `--url` without `--env`). */
  history?: () => Promise<DeployHistoryRow[]>;
  /** The environment's name, for the commands the schema rollback finding suggests. */
  env?: string;
  /** `--allow-schema-rollback`: a rollback is reported but does not fail the preflight. */
  allowSchemaRollback?: boolean;
  /**
   * `--allow-e2ee-migration` / `--allow-e2ee-downgrade` (docs/design/e2ee.md §7.1): the shards plan with the `.e2ee()`
   * refusals these relax, as the deploy with the same flags would migrate.
   */
  e2eeAllow?: E2eeAllowFlags;
  /** The Ember runtime version this deploy would ship (to warn when the deployed planner is another release). */
  localRuntime?: string | null;
  concurrency?: number;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  /** Each call to the runtime (capabilities, one shard's preflight) gives up after this long (ms, default 15 s). */
  timeoutMs?: number;
  /**
   * The `.e2ee()` guard only (`e2eeDeployGuard`): the Worker its answers must come from. The capabilities call must
   * answer with one of `versions` (the script's active versions, read from the Cloudflare API), and every shard is then
   * asked pinned to that version (`cloudflare-workers-version-overrides`). Another answer (another Worker behind the
   * URL, or a runtime without `EMBER_VERSION`) asks no shard (`unchecked: *`).
   */
  bind?: { worker: string; versions: readonly string[] };
  /**
   * The `.e2ee()` guard only (#203): the deploy's arm token (sent with `--allow-e2ee-*`). Each shard records it when
   * its plan with the flags is `ok`, and the new Worker applies `EMBER_E2EE_ALLOW` only on shards that did: one this
   * guard never asked keeps its refusals. A shard that answers `ok` without recording it is unchecked.
   */
  arm?: string;
  /**
   * The `.e2ee()` guard only (#203): this CLI's `E2EE_PLANNER_VERSION`. A deployed runtime that does not report the
   * same `e2eePlannerVersion` plans without these rules: with `arm` nothing is checked (fail closed), else a warning.
   */
  plannerVersion?: number;
  /**
   * The `.e2ee()` guard only (#203): also ask every shard of global:main's catalog (`GET /api/_ember/shards`), unioned
   * with `catalog` (a shard that registered there but not in the registry is asked too). With `arm`, a catalog that
   * cannot be read leaves every shard unchecked (fail closed: the registry alone is best effort).
   */
  directory?: boolean;
  /** Waits between `GET /shards/migration` retries (tests pass a fake). */
  sleep?: (ms: number) => Promise<void>;
}

/** Admin feature the endpoint is listed under in `GET /api/_ember/capabilities`. */
export const PREFLIGHT_FEATURE = "preflight";

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

type Body = { ok?: boolean; value?: unknown; error?: { code?: string; message?: string }; level?: unknown; features?: unknown };

async function getJson(res: Response): Promise<Body | null> {
  try {
    return (await res.json()) as Body;
  } catch {
    return null;
  }
}

/** The deployed Worker has no `EMBER_ADMIN_TOKEN` yet (the deploy about to run may be the one installing it). */
export class AdminDisabled extends Error {
  override readonly name = "AdminDisabled";
}

function tokenError(res: Response, body: Body | null): Error | null {
  if (res.status === 403 && body?.error?.code === "admin_disabled")
    return new AdminDisabled("The Worker has no EMBER_ADMIN_TOKEN: deploy once with EMBER_ADMIN_TOKEN set (it is uploaded as a secret) or set the secret by hand.");
  if (res.status === 401) return new Error("The Worker rejected the admin token (EMBER_ADMIN_TOKEN, or --admin-token, differs from the deployed secret).");
  return null;
}

/** The deployed runtime's admin level and whether it serves the preflight endpoint (a 404 is level 1, before capabilities). */
/** Default of `PreflightOptions.timeoutMs`. */
export const PREFLIGHT_TIMEOUT_MS = 15_000;
const deadline = (o: Pick<PreflightOptions, "timeoutMs">): AbortSignal => AbortSignal.timeout(o.timeoutMs ?? PREFLIGHT_TIMEOUT_MS);

export async function preflightSupport(o: Pick<PreflightOptions, "url" | "adminToken" | "fetch" | "timeoutMs">): Promise<{ supported: boolean; level: number; e2ee?: boolean; version?: string; e2eePlannerVersion?: number; features?: string[]; directory?: { protocol: number | null } }> {
  checkCredentialUrl(o.url);
  let res: Response;
  try {
    res = await directFetch(o.fetch)(apiUrl(o.url, "/api/_ember/capabilities"), { headers: { authorization: `Bearer ${o.adminToken}` }, signal: deadline(o) });
  } catch (e) {
    // No answer in time: the runtime is not there to ask (as a network error), never a hang.
    if ((e as { name?: unknown }).name === "TimeoutError" || (e as { name?: unknown }).name === "AbortError") throw new CapabilitiesUnavailable(`GET /api/_ember/capabilities did not answer within ${o.timeoutMs ?? PREFLIGHT_TIMEOUT_MS} ms`);
    throw e;
  }
  const body = await getJson(res);
  const bad = tokenError(res, body);
  if (bad) throw bad;
  if (res.status === 404) return { supported: false, level: 1 };
  if (!res.ok || !body?.ok) throw new CapabilitiesUnavailable(`GET /api/_ember/capabilities answered HTTP ${res.status}`);
  const features = Array.isArray(body.features) ? body.features.filter((f): f is string => typeof f === "string") : [];
  const e2ee = (body as { e2ee?: unknown }).e2ee;
  const version = (body as { version?: unknown }).version;
  const planner = (body as { e2eePlannerVersion?: unknown }).e2eePlannerVersion;
  const directory = (body as { directory?: { protocol?: unknown } }).directory;
  return {
    ...(directory && typeof directory === "object" ? { directory: { protocol: typeof directory.protocol === "number" ? directory.protocol : null } } : {}),
    supported: features.includes(PREFLIGHT_FEATURE),
    level: Number(body.level) || 2,
    features,
    ...(typeof e2ee === "boolean" ? { e2ee } : {}),
    ...(typeof version === "string" && VERSION_ID.test(version) ? { version } : {}),
    ...(typeof planner === "number" && Number.isSafeInteger(planner) ? { e2eePlannerVersion: planner } : {}),
  };
}

/** Admin feature of global:main's shard catalog (`GET /api/_ember/shards`, level 19). */
export const SHARDS_FEATURE = "shards";
/** `lossy=ok` on `GET /shards` and the root's loss facts (admin level 29, #218 slice 5a′, catalog §4.4). */
export const LOSSES_FEATURE = "shards-losses";

/**
 * Every shard of the runtime's catalog (`GET /api/_ember/shards`, pages until `next` is null), on the pinned version
 * (`headers`). `kindsAll` (a runtime with `shards-kinds-all`, catalog §6.2): every kind the catalog holds, the ones
 * dropped from the schema included; else the deployed schema's kinds. Throws when a page cannot be read.
 */
/** `GET /shards` answered 503 `directory_lossy` (§4.4): the bucketed catalog has an unacknowledged loss. */
export class CatalogLossyError extends Error {
  override readonly name = "CatalogLossyError";
}

export async function directoryShards(o: Pick<PreflightOptions, "url" | "adminToken" | "fetch" | "timeoutMs"> & { headers?: Record<string, string>; kindsAll?: boolean; onLossy?: () => void }): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 100_000; pages++) {
    // `onLossy` (a runtime with `shards-losses`, §4.4): the caller reads a lossy catalog (`lossy=ok`) and is told, so
    // it never counts the list as complete. Without it a lossy catalog answers 503 `directory_lossy` (fail closed).
    const query = [...(o.kindsAll ? ["kinds=all"] : []), ...(o.onLossy ? ["lossy=ok"] : []), ...(cursor ? [`cursor=${encodeURIComponent(cursor)}`] : [])];
    const path: string = `/api/_ember/shards${query.length ? `?${query.join("&")}` : ""}`;
    const res = await directFetch(o.fetch)(apiUrl(o.url, path), { headers: { ...(o.headers ?? {}), authorization: `Bearer ${o.adminToken}` }, signal: deadline(o) });
    const body = (await getJson(res)) as (Body & { shards?: Array<{ shard?: unknown }>; next?: unknown; lossy?: unknown }) | null;
    const bad = tokenError(res, body);
    if (bad) throw bad;
    if (res.status === 503 && body?.error?.code === "directory_lossy") throw new CatalogLossyError(`GET /api/_ember/shards answered HTTP 503: ${body.error.message ?? "directory_lossy"}`);
    if (!res.ok || !body?.ok || !Array.isArray(body.shards)) throw new Error(`GET /api/_ember/shards answered HTTP ${res.status}${body?.error?.message ? `: ${body.error.message}` : ""}`);
    if (body.lossy === true) o.onLossy?.();
    for (const x of body.shards) if (typeof x.shard === "string") out.push(x.shard);
    if (body.next === null || body.next === undefined) return out;
    if (typeof body.next !== "string" || body.next === cursor) throw new Error("GET /api/_ember/shards: a page without progress");
    cursor = body.next;
  }
  throw new Error("GET /api/_ember/shards: too many pages");
}

/** A Worker version id as the capabilities endpoint reports it (`EMBER_VERSION`), safe in a header. */
const VERSION_ID = /^[A-Za-z0-9-]{1,64}$/;
/** Cloudflare's per-request version pin (gradual deployments): `<worker>="<version id>"`. */
export const VERSION_OVERRIDE_HEADER = "cloudflare-workers-version-overrides";

/** The capabilities endpoint did not answer (network, 5xx): the runtime is not there to ask, not a refusal. */
export class CapabilitiesUnavailable extends Error {
  override readonly name = "CapabilitiesUnavailable";
}

async function shardsToCheck(o: PreflightOptions, log: (l: string) => void): Promise<{ shards: string[]; unknown: string[] }> {
  if (o.shards?.length) {
    const asked = [...new Set(["global:main", ...o.shards])];
    if (!o.catalog || o.unlisted) return { shards: asked, unknown: [] };
    // Waking a shard that never existed would create it: only shards the catalog knows are asked.
    const known = new Set(await o.catalog());
    known.add("global:main");
    return { shards: asked.filter((s) => known.has(s)), unknown: asked.filter((s) => !known.has(s)) };
  }
  if (!o.catalog) {
    log("  no registry catalog for this target: checking global:main only (pass --env, or --shard kind:key)");
    return { shards: ["global:main"], unknown: [] };
  }
  return { shards: [...new Set(["global:main", ...(await o.catalog())])], unknown: [] };
}

async function askShard(o: PreflightOptions & { headers?: Record<string, string> }, shard: string): Promise<PreflightOutcome> {
  try {
    const res = await directFetch(o.fetch)(apiUrl(o.url, "/api/_ember/preflight", o.unlisted || o.catalog !== undefined), {
      method: "POST",
      headers: { ...(o.headers ?? {}), authorization: `Bearer ${o.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ shard, schema: o.schema, ...(o.e2eeAllow && (o.e2eeAllow.migration || o.e2eeAllow.downgrade) ? { e2eeAllow: o.e2eeAllow, ...(o.arm ? { arm: o.arm } : {}) } : {}) }),
      signal: deadline(o),
    });
    const body = await getJson(res);
    const bad = tokenError(res, body);
    if (bad) return { shard, state: "error", error: bad.message };
    if (!res.ok || !body?.ok || !body.value) return { shard, state: "error", error: `HTTP ${res.status}: ${body?.error?.code ?? "error"}: ${body?.error?.message ?? "no answer"}` };
    const answer = body.value as ShardPreflight;
    return { shard, state: answer.result.status, answer };
  } catch (e) {
    return { shard, state: "error", error: (e as Error).message };
  }
}

const DESTRUCTIVE = new Set(["dropColumn", "dropIndex", "rebuildTable", "dropTable"]);

function describeStep(s: PreflightStep): string {
  const what = [s.table, s.field ?? s.index].filter(Boolean).join(".");
  const extra = s.op === "createIndex" ? ` (${s.kind}${s.staged ? ", over existing rows" : ""})` : "";
  return `${s.op} ${what}${extra}${s.reason ? `: ${s.reason}` : ""}`;
}

/** Lines for one shard (also used by tests). */
export function formatOutcome(x: PreflightOutcome): string[] {
  if (x.state === "error") return [`  ✗ ${x.shard}: cannot check: ${x.error}`];
  const a = x.answer;
  const r = a.result;
  const out: string[] = [];
  const now = a.refused ? ` (refusing the deployed schema now: ${a.refused.code})` : "";
  if (r.status === "unchecked") return [`  ✗ ${x.shard}: cannot check: ${r.code}: ${r.message}${now}`];
  const from = r.fromVersion?.slice(0, 12) ?? "none";
  if (r.status === "refused") {
    out.push(`  ✗ ${x.shard}: would REFUSE schema ${from} → ${r.toVersion.slice(0, 12)}${now}`);
    for (const s of r.steps.filter((s) => s.op === "refuse")) out.push(`      ${s.table}${s.field ? `.${s.field}` : ""}: ${s.reason}${s.e2ee ? `  [${e2eeHint(s.e2ee, s.archive)}]` : ""}`);
    return out;
  }
  if (!r.changed) out.push(`  ✓ ${x.shard}: schema unchanged (${from})${now}`);
  else {
    const counted = r.steps.filter((s) => s.op !== "noop");
    out.push(`  ✓ ${x.shard}: ${from} → ${r.toVersion.slice(0, 12)}: ${counted.length} step(s)${r.staged.length ? `, ${r.staged.length} index(es) over existing rows (built at once if small, else in the background)` : ""}${now}`);
    for (const s of r.steps) out.push(`      ${DESTRUCTIVE.has(s.op) ? "! " : ""}${describeStep(s)}`);
  }
  for (const c of r.conversions) out.push(`      convert ${c.table} to compact storage${c.skipped ? ` (not yet: ${c.skipped})` : ""}`);
  return out;
}

export async function preflightDeploy(opts: PreflightOptions): Promise<PreflightReport> {
  // Checked before the first request (the CLI's resolveBaseUrl checks too; this is for other callers), and every
  // request below reads this copy, so the URL that was checked is the one the token goes to.
  checkCredentialUrl(opts.url);
  const o = { ...opts };
  const log = o.log ?? ((l: string) => console.log(l));
  log(`Preflight: schema ${o.schema.version.slice(0, 12)} against ${o.url} (nothing is uploaded or written)`);
  // The schema rollback check needs no runtime: it reads the registry, so it is reported even when the shards cannot be
  // asked. The deployed runtime answers, so the Worker exists (no first-deploy case here).
  let schemaHistory: SchemaHistoryCheck | undefined;
  if (o.history) {
    schemaHistory = await checkSchemaHistory(o.history, o.schema.version, { allowed: !!o.allowSchemaRollback });
    if (schemaHistory.status === "unchecked") log(`  ${schemaHistoryWarning(schemaHistory.reason)}`);
    if (schemaHistory.status === "rollback") for (const l of schemaRollbackLines(schemaHistory.rollback, { env: o.env ?? "<env>", allowed: schemaHistory.allowed, dryRun: true })) log(`  ${l}`);
  } else log("  no registry deploy history for this target: schema rollback not checked (pass --env)");
  const rollback = schemaHistory?.status === "rollback" && !schemaHistory.allowed;
  const withHistory = schemaHistory ? { schemaHistory } : {};
  const support = await preflightSupport(o);
  if (!support.supported) {
    log(`  ✗ the deployed runtime is too old to preflight (admin API level ${support.level}; POST /api/_ember/preflight is missing): nothing was checked`);
    if (rollback) log("Preflight failed: schema rollback without --allow-schema-rollback; no shard could be asked");
    return { tooOld: { level: support.level }, outcomes: [], ...withHistory, exitCode: 1 };
  }
  const { shards, unknown } = await shardsToCheck(o, log);
  const outcomes: PreflightOutcome[] = [
    ...unknown.map((shard): PreflightOutcome => ({ shard, state: "error", error: "not in the registry catalog (asking it would create the shard)" })),
    ...(await pool(shards, o.concurrency ?? 8, (s) => askShard(o, s))),
  ];
  for (const x of outcomes) for (const l of formatOutcome(x)) log(l);
  const runtimes = [...new Set(outcomes.flatMap((x) => (x.state !== "error" && x.answer.runtime ? [x.answer.runtime] : [])))];
  if (o.localRuntime && runtimes.some((r) => r !== o.localRuntime)) {
    log(`  note: the plan comes from the deployed runtime (${runtimes.join(", ")}); this deploy ships ${o.localRuntime}, whose planner may decide differently`);
  }
  const bad = outcomes.filter((x) => x.state !== "ok");
  const refused = bad.filter((x) => x.state === "refused").length;
  const why = rollback ? "schema rollback without --allow-schema-rollback; " : "";
  log(
    bad.length
      ? `Preflight failed: ${why}${refused} shard(s) would refuse, ${bad.length - refused} could not be checked (of ${outcomes.length})`
      : rollback
        ? `Preflight failed: ${why}${outcomes.length} shard(s) would accept schema ${o.schema.version.slice(0, 12)}`
        : `Preflight passed: ${outcomes.length} shard(s) would accept schema ${o.schema.version.slice(0, 12)}`,
  );
  return { outcomes, ...withHistory, exitCode: bad.length || rollback ? 1 : 0 };
}

// ------------------------------------------------------------------------------------------------ `.e2ee()` guards

/** The deploy's `--allow-e2ee-migration` / `--allow-e2ee-downgrade` (the planner's `E2eeAllow`). */
export type E2eeAllowFlags = { migration?: boolean; downgrade?: boolean };

export const ALLOW_E2EE_MIGRATION_FLAG = "--allow-e2ee-migration";
export const ALLOW_E2EE_DOWNGRADE_FLAG = "--allow-e2ee-downgrade";

/** What relaxes (or resolves) a `.e2ee()` refusal of the planner (`E2EE_RELAXED_BY` of @freecorps/ember-server). `archive`: over old rows in R2. */
export function e2eeHint(kind: string, archive = false): string {
  if (archive) {
    const back = "bring the old rows back first (ember cold restore; ember e2ee migrate does not reach R2), migrate, then deploy";
    if (kind === "downgrade" || kind === "wkm") return `keep it as it is, or ${back}, or ${ALLOW_E2EE_DOWNGRADE_FLAG}`;
    return `no flag: ${back}, or keep it as it is`;
  }
  switch (kind) {
    case "downgrade":
      return `${ALLOW_E2EE_DOWNGRADE_FLAG} (the documents' encrypted fields go to clear as they are written), or keep the table as it is`;
    case "wkm":
      return `keep the mode in wkms and re-seal first (ember e2ee migrate --direction reseal-scope | rekey | upgrade-pq), or ${ALLOW_E2EE_DOWNGRADE_FLAG}`;
    case "encrypt":
      return "ember e2ee migrate --direction encrypt until 0 documents are in clear, then deploy";
    case "remove":
      return "ember e2ee migrate --direction decrypt until 0 documents are encrypted, then deploy";
    case "scope":
      return "no flag: the runners re-seal under the schema's scope only; ember e2ee migrate --direction decrypt first (with mode \"optional\"), or move the documents to a new table";
    case "files":
      return "no flag: the file references in _e2ee.files would never be released; keep the file field until no document references a file (decrypt, or write the documents without it)";
    case "bodies":
      return "no flag: the sealed bodies would lose their keys; with the field still encrypted and mode \"optional\", ember e2ee migrate --direction decrypt, then deploy this schema, then --direction encrypt";
    case "blindIndex":
      return `${ALLOW_E2EE_MIGRATION_FLAG}, then recompute the blind indexes (ember e2ee migrate --direction rekey --all-documents, whose re-seal recomputes every _bi_*)`;
    default:
      return `${ALLOW_E2EE_MIGRATION_FLAG}, then ember e2ee migrate --direction reshape-fields`;
  }
}

/** One `.e2ee()` refusal of one shard. */
export type E2eeRefusalLine = { shard: string; table: string; field?: string; e2ee: string; archive?: true; reason: string };

/** The `.e2ee()` refusals in a preflight's outcomes (every other refusal is the normal planner's). */
export function e2eeRefusals(outcomes: readonly PreflightOutcome[]): E2eeRefusalLine[] {
  const out: E2eeRefusalLine[] = [];
  for (const x of outcomes) {
    if (x.state !== "refused" || x.answer.result.status !== "refused") continue;
    for (const s of x.answer.result.steps) if (s.op === "refuse" && s.e2ee) out.push({ shard: x.shard, table: s.table, ...(s.field ? { field: s.field } : {}), e2ee: s.e2ee, ...(s.archive ? { archive: true as const } : {}), reason: s.reason ?? "" });
  }
  return out;
}

function e2eeLines(refusals: readonly E2eeRefusalLine[], env: string, nothing: string): string[] {
  const shards = new Set(refusals.map((r) => r.shard)).size;
  const kinds = new Set(refusals.filter((r) => !r.archive || r.e2ee === "downgrade" || r.e2ee === "wkm").map((r) => r.e2ee));
  const flags = [kinds.has("downgrade") || kinds.has("wkm") ? ALLOW_E2EE_DOWNGRADE_FLAG : "", [...kinds].some((k) => k === "field" || k === "blindIndex") ? ALLOW_E2EE_MIGRATION_FLAG : ""].filter(Boolean);
  // No flag relaxes these (`E2EE_RELAXED_BY`): the deploy waits for a data migration (or a schema change).
  const blocked = refusals.some((r) => r.archive && r.e2ee !== "downgrade" && r.e2ee !== "wkm") || [...kinds].some((k) => k === "encrypt" || k === "remove" || k === "scope" || k === "files" || k === "bodies");
  return [
    `e2ee: the schema would be refused by ${shards} shard(s) over their encrypted (or still clear) documents:`,
    ...refusals.map((r) => `  ${r.shard}  ${r.table}${r.field ? `.${r.field}` : ""}: ${r.reason}  [${e2eeHint(r.e2ee, r.archive)}]`),
    `  ${nothing}.${flags.length && !blocked ? ` To deploy it anyway: ember deploy --env ${env} ${flags.join(" ")}` : ""}`,
  ];
}

/** `ember deploy` over a `.e2ee()` downgrade (required -> optional, a field to clear, a mode dropped from wkms) without --allow-e2ee-downgrade. */
export class E2eeDowngradeError extends Error {
  override readonly name = "E2eeDowngradeError";
  readonly refusals: readonly E2eeRefusalLine[];
  constructor(refusals: readonly E2eeRefusalLine[], env: string) {
    super(e2eeLines(refusals, env, "nothing was uploaded").join("\n"));
    this.refusals = refusals;
  }
}

/** `ember deploy` over another `.e2ee()` refusal (the payload, scope, files, blind indexes; documents in clear / encrypted). */
export class E2eeMigrationError extends Error {
  override readonly name = "E2eeMigrationError";
  readonly refusals: readonly E2eeRefusalLine[];
  constructor(refusals: readonly E2eeRefusalLine[], env: string) {
    super(e2eeLines(refusals, env, "nothing was uploaded").join("\n"));
    this.refusals = refusals;
  }
}

/**
 * `ember deploy --allow-e2ee-*` with shards the guard could not check: the allowance (`EMBER_E2EE_ALLOW`) applies to
 * every shard on the schema version, so an unchecked one would take the relaxed change over documents nobody looked
 * at. Thrown before anything is uploaded; `unchecked` names them (`*`: none could be asked; `+`: every shard but
 * `global:main`, with no shard catalog to list them). `hint`: the last line, when retrying is not the way out.
 */
export class E2eeCoverageError extends Error {
  override readonly name = "E2eeCoverageError";
  readonly unchecked: readonly { shard: string; error: string }[];
  constructor(flags: readonly string[], unchecked: readonly { shard: string; error: string }[], env: string, hint?: string) {
    const list = unchecked.map((u) => `  ${u.shard === "*" ? "every shard" : u.shard === "+" ? "every shard but global:main" : u.shard}: ${u.error}`);
    const none = unchecked.some((u) => u.shard === "*");
    const rest = unchecked.some((u) => u.shard === "+");
    super(
      [
        `e2ee: ${flags.join(" ")} needs the deploy guard to check every shard, and ${none ? "none could be checked" : rest ? "only global:main could be" : `${unchecked.length} could not be`}:`,
        ...list,
        `The allowance would apply to every shard on this schema version, the unchecked ones included; nothing was uploaded. ${hint ?? `Retry once they answer (\`ember deploy --preflight --env ${env}\` asks them), or deploy without the flag.`}`,
      ].join("\n"),
    );
    this.unchecked = unchecked;
  }
}

export type E2eeGuardReport = {
  /** Shards asked (and how many answered). */
  shards: number;
  /** The deployed Worker has (or had) `.e2ee()` (`capabilities.e2ee`). */
  deployedE2ee?: boolean;
  refusals: E2eeRefusalLine[];
  /** Shards that could not be checked (the shards themselves still refuse at boot: MigrationRefused). */
  unchecked: Array<{ shard: string; error: string }>;
  /** The deployed runtime has no preflight endpoint. */
  tooOld?: boolean;
  /** The deployed runtime's `e2eePlannerVersion` when it is not the CLI's (`plannerVersion`; null: it reports none). */
  plannerMismatch?: { deployed: number | null; expected: number };
  /**
   * Every shard of a complete catalog was asked and answered (`catalog` given, no `shards` filter, nothing
   * `unchecked`, not `tooOld`), by the Worker `bind` names when given. What a relaxing flag needs (`ember deploy`).
   */
  complete: boolean;
};

/**
 * The `.e2ee()` guard `ember deploy` runs before uploading (docs/design/e2ee.md §7.1): every shard of the catalog
 * plans the schema with the flags (`e2eeAllow`), and any `.e2ee()` refusal stops the deploy (`E2eeDowngradeError`
 * for a downgrade, `E2eeMigrationError` otherwise) with the per-shard counts. Nothing is written anywhere. A shard
 * that cannot be asked does not stop it (it would refuse the schema itself when it wakes, as before).
 */
export async function e2eeDeployGuard(o: PreflightOptions): Promise<E2eeGuardReport> {
  checkCredentialUrl(o.url);
  const log = o.log ?? ((l: string) => console.log(l));
  let support: Awaited<ReturnType<typeof preflightSupport>>;
  try {
    support = await preflightSupport(o);
  } catch (e) {
    // The runtime did not answer (a network error, a 5xx): a warning, as for a shard that cannot be asked (each shard
    // still refuses the schema itself when it wakes). A bad URL or a refused token stays an error.
    if (e instanceof CapabilitiesUnavailable || e instanceof TypeError) return { shards: 0, refusals: [], unchecked: [{ shard: "*", error: (e as Error).message }], complete: false };
    // The deployed Worker has no admin token yet: this deploy installs it, so nothing can be asked now (a warning).
    if (e instanceof AdminDisabled) return { shards: 0, refusals: [], unchecked: [{ shard: "*", error: "the deployed Worker has no EMBER_ADMIN_TOKEN yet" }], complete: false };
    throw e;
  }
  const deployed = support.e2ee === true ? { deployedE2ee: true } : {};
  if (!support.supported) return { shards: 0, refusals: [], unchecked: [], tooOld: true, ...deployed, complete: false };
  // Bound to the Worker being deployed: the URL must answer as one of its active versions, and every shard is asked
  // on that version (a URL serving another Worker, or a gradual split's other version, never answers for it).
  let pin: Record<string, string> = {};
  if (o.bind) {
    const v = support.version;
    if (!v || !o.bind.versions.includes(v)) {
      const origin = new URL(o.url).origin;
      const error = `${origin} did not answer as ${o.bind.worker} (${v ? `version ${v} is not one of its active versions` : "no Worker version reported: a runtime without EMBER_VERSION"}); pass --url with ${o.bind.worker}'s own URL, or drop it`;
      return { shards: 0, refusals: [], unchecked: [{ shard: "*", error }], ...deployed, complete: false };
    }
    pin = { [VERSION_OVERRIDE_HEADER]: `${o.bind.worker}="${v}"` };
  }
  // #203: a runtime whose planner predates (or postdates) these `.e2ee()` rules plans without them: with a relaxing
  // flag nothing it answers is trusted (fail closed), without one it is said loudly.
  let plannerMismatch: E2eeGuardReport["plannerMismatch"];
  if (o.plannerVersion !== undefined && support.e2eePlannerVersion !== o.plannerVersion) {
    plannerMismatch = { deployed: support.e2eePlannerVersion ?? null, expected: o.plannerVersion };
    const what = `the deployed runtime's E2EE planner is ${support.e2eePlannerVersion === undefined ? "older (it reports no e2eePlannerVersion)" : `version ${support.e2eePlannerVersion}`}, this CLI's is ${o.plannerVersion}`;
    if (o.arm) return { shards: 0, refusals: [], unchecked: [{ shard: "*", error: `${what}: its plans are not this deploy's rules (deploy the runtime once without --allow-e2ee-*, then again with it)` }], ...deployed, plannerMismatch, complete: false };
    log(`  warning: e2ee deploy guard: ${what}; its plans may miss .e2ee() rules (each shard still applies the new runtime's rules when it migrates)`);
  }
  const listed = await shardsToCheck({ ...o, log: () => {} }, log);
  let { shards } = listed;
  const { unknown } = listed;
  // global:main's own catalog (every shard registers there; a `.e2ee()` shard before its first write), unioned with the
  // registry's best-effort list. With a relaxing flag, one that cannot be read checks nothing (fail closed).
  // An unread catalog (a warning without a relaxing flag) never makes the guard `complete`.
  let directoryRead = true;
  let lossy = false;
  if (o.directory && !o.shards?.length) {
    try {
      if (!(support.features ?? []).includes(SHARDS_FEATURE)) throw new Error("the deployed runtime has no GET /api/_ember/shards (admin level 19)");
      // `kinds=all` adds the shards of kinds dropped from the schema (catalog §13 slice 3a: stricter, never less complete).
      shards = [...new Set([...shards, ...(await directoryShards({ ...o, headers: pin, kindsAll: (support.features ?? []).includes("shards-kinds-all"), ...((support.features ?? []).includes(LOSSES_FEATURE) ? { onLossy: () => (lossy = true) } : {}) }))])];
    } catch (e) {
      const error = `global:main's shard catalog could not be read (${(e as Error).message})`;
      if (o.arm) return { shards: 0, refusals: [], unchecked: [{ shard: "*", error }], ...deployed, ...(plannerMismatch ? { plannerMismatch } : {}), complete: false };
      directoryRead = false;
      log(`  warning: e2ee deploy guard: ${error}; only the registry's shards are asked`);
    }
  }
  // The single rule's directory conditions (catalog §6.3), in both layouts.
  // Independent reads: the directory conditions run while the shards are asked.
  const gapsRead = o.directory && !o.shards?.length && directoryRead ? catalogGaps(o, support, pin, log) : Promise.resolve([]);
  const [gaps, outcomes] = await Promise.all([gapsRead, pool(shards, o.concurrency ?? 8, (s) => askShard({ ...o, headers: pin }, s))]);
  const refusals = e2eeRefusals(outcomes);
  const unchecked = [
    ...gaps,
    // A lossy catalog (§4.4): read with `lossy=ok`, never complete until `ember shards directory ack-loss`.
    ...(lossy ? [{ shard: "*", error: "the bucketed catalog is lossy (an unacknowledged loss): shards may be missing from it until `ember shards directory ack-loss`" }] : []),
    ...unknown.map((shard) => ({ shard, error: "not in the registry catalog" })),
    ...outcomes.flatMap((x) => (x.state === "error" ? [{ shard: x.shard, error: x.error }] : x.state === "unchecked" && x.answer.result.status === "unchecked" ? [{ shard: x.shard, error: x.answer.result.message }] : [])),
    // Armed: a shard that planned `ok` but did not record the token would not apply the allowance (it keeps its refusal).
    ...(o.arm ? outcomes.flatMap((x) => (x.state === "ok" && (x.answer as ShardPreflight & { armed?: unknown }).armed !== true ? [{ shard: x.shard, error: "it did not record the deploy's arm token (an older runtime)" }] : [])) : []),
  ];
  return { shards: outcomes.length, refusals, unchecked, ...deployed, ...(plannerMismatch ? { plannerMismatch } : {}), complete: !!o.catalog && !o.shards?.length && directoryRead && unchecked.length === 0 };
}

/**
 * The directory conditions of the guard's single rule (catalog §6.3), as unchecked entries (each makes the guard not
 * complete): `GET /shards/migration` unreadable after its retries; in the `buckets` layout, a root that did not answer
 * as decided, a pending root-reset loss, the occupancy cross-check finding a pair the root lacked or not running
 * (`shards-occupancy-cross-check`: bucketed environments before slice 6b′ are experimental), a quarantined name, or a pinned
 * version without bucket support. In the `global` layout the root's fields are advisory
 * (X-m1): an unreachable root is a note, never a gap. A runtime without the endpoint is in the `global` layout with no
 * root (W3).
 */
async function catalogGaps(o: Pick<PreflightOptions, "url" | "adminToken" | "fetch" | "timeoutMs" | "sleep" | "registryLosses">, support: { features?: string[]; directory?: { protocol: number | null } }, pin: Record<string, string>, log: (l: string) => void): Promise<Array<{ shard: string; error: string }>> {
  if (!(support.features ?? []).includes("shards-migration")) return [];
  // The guard's own deadline per request, not the admin client's longer default.
  const t = { url: o.url, adminToken: o.adminToken, headers: pin, timeoutMs: o.timeoutMs ?? PREFLIGHT_TIMEOUT_MS, ...(o.fetch ? { fetch: o.fetch } : {}) };
  let s: Awaited<ReturnType<typeof directoryStatus>>;
  try {
    s = await directoryStatus(t, o.sleep ? { sleep: o.sleep } : {});
  } catch (e) {
    return [{ shard: "*", error: `GET /api/_ember/shards/migration could not be read (${(e as Error).message}): the catalog's completeness is unknown` }];
  }
  if (!s) return [];
  const out: Array<{ shard: string; error: string }> = [];
  // A reset root whose layouts disagree refuses every call (§4.5): a gap in any layout it is reported in.
  if (s.mismatch) out.push({ shard: "*", error: `the directory root refuses every call: ${s.mismatch}` });
  if (s.layout === "global") {
    if (s.root === "unknown") log("  note: e2ee deploy guard: directory root unreachable: restore records not checked");
  } else {
    if (s.root !== "decided") out.push({ shard: "*", error: `the directory root answered "${s.root}", not decided` });
    else if (s.rootLayout === false) out.push({ shard: "*", error: "the directory root holds no layout (it lost it): the catalog may miss shards" });
    if (s.losses?.pending?.length) out.push({ shard: "*", error: `a root-reset loss is pending (${s.losses.pending.join(", ")}): the catalog may miss shards` });
    // §4.5 V1: a bucket row hidden by a lost occupancy row; the check inserts what it finds, so a re-run can be complete.
    if (!(support.features ?? []).includes(OCCUPANCY_CHECK_FEATURE)) out.push({ shard: "*", error: "this runtime cannot cross-check the bucketed catalog's occupancy (shards-occupancy-cross-check): a bucketed environment is not checked complete before it" });
    else {
      try {
        const c = await occupancyCheck({ ...t, timeoutMs: o.timeoutMs ?? OCCUPANCY_TIMEOUT_MS }, o.sleep ? { sleep: o.sleep } : {});
        if (c.missing.length) out.push({ shard: "*", error: `the occupancy cross-check found ${c.missing.length} group(s) the directory root did not list (${c.missing.slice(0, 5).join(", ")}): run again once repaired` });
        for (const e of c.errors) out.push({ shard: "*", error: `the occupancy cross-check: ${e}` });
      } catch (e) {
        out.push({ shard: "*", error: e instanceof DirectoryMismatchError ? e.message : `the occupancy cross-check could not run (${(e as Error).message})` });
      }
    }
    if (support.directory?.protocol == null) out.push({ shard: "*", error: "the pinned version reports no bucket support: it would read the legacy table alone" });
    // Readers take the maximum of each counter (§4.4): the registry's, which the root may lag behind, and the root's.
    let reg: { since: number; acked: number; quarantined?: readonly string[] } | null = null;
    try {
      reg = (await o.registryLosses?.()) ?? null;
    } catch (e) {
      out.push({ shard: "*", error: `the registry's losses could not be read (${(e as Error).message}): the catalog's completeness is unknown` });
    }
    const since = Math.max(s.losses?.since ?? 0, reg?.since ?? 0);
    const acked = Math.max(s.losses?.acked ?? 0, reg?.acked ?? 0);
    if (since > acked) out.push({ shard: "*", error: `the directory records loss ${since}, acknowledged up to ${acked}: the catalog may miss shards` });
    // §6.3: each name `migrate` quarantined is unchecked (its rows may be in no bucket).
    for (const q of reg?.quarantined ?? []) out.push({ shard: q, error: "quarantined in the registry by `ember shards directory migrate`" });
  }
  return out;
}

/** Why the shard catalog of the running Worker may miss shards (the conditions above); []: it is complete. */
export async function catalogProblems(o: Pick<PreflightOptions, "url" | "adminToken" | "fetch" | "timeoutMs" | "sleep" | "registryLosses"> & { headers?: Record<string, string> }): Promise<string[]> {
  const gaps = await catalogGaps(o, await preflightSupport(o), o.headers ?? {}, () => {});
  return gaps.map((g) => (g.shard === "*" ? g.error : `${g.shard}: ${g.error}`));
}

/** Throws the guard's error for `report` (nothing when no `.e2ee()` refusal). */
export function throwE2eeRefusals(report: Pick<E2eeGuardReport, "refusals">, env: string): void {
  if (!report.refusals.length) return;
  if (report.refusals.some((r) => r.e2ee === "downgrade" || r.e2ee === "wkm")) throw new E2eeDowngradeError(report.refusals, env);
  throw new E2eeMigrationError(report.refusals, env);
}
