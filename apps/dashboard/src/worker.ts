// Ember Dashboard Worker (PLAN §21): deployed by `ember dashboard deploy` into the user's own account. Serves the SPA
// and a JSON API over the account registry (D1 binding REGISTRY), Analytics Engine (SQL API) and each project's
// admin endpoints (`/api/_ember/*`, through service bindings when present, else the public URL).
//
// The contract (roles, endpoints, what each requires) is docs/design/contracts.md "Dashboard"; `ROUTES` below is the
// same table in code. In short:
//   - every /api route needs a login (auth.ts): Cloudflare Access or a dashboard token; roles `read` and `admin`;
//   - GET routes need `read`; every other method is a write: `admin`, Origin + CSRF token (security.ts), audited
//     before it runs (audit.ts), and a typed confirmation for destructive ones on protected environments;
//   - an admin endpoint the project's runtime does not have answers 501 `runtime_outdated` (projects.ts).

import { allOf, auditBegin, auditDenied, auditFinish, ensureTables, listAudit, MAX_ARGS_TEXT, type AuditEntry, type D1Like } from "./audit.ts";
import { accessConfigured, authenticate, type AuthEnv, type Principal, type Role } from "./auth.ts";
import { b64url, err, json, MAX_BODY_BYTES, readJsonObject, readLimited } from "./http.ts";
import {
  analyticsSql,
  functionErrorsSql,
  functionSeriesSql,
  functionStatsSql,
  parseFunctionErrors,
  parseFunctionSeries,
  parseFunctionStats,
  parseShardStats,
  shardStatsSql,
  bucketMinutes,
  jobHistorySql,
  parseJobHistory,
  rumAggregate,
  RUM_MAX_ROWS,
  rumSql,
  parseUsageTotals,
  usageTotalsSql,
  functionTotalsSql,
  parseFunctionTotals,
} from "./metrics-sql.ts";
import { relayTail, workersTailConnector, type TailConnector } from "./tail.ts";
import { environment, outdated, pass, probeCapabilities, projectAdmin, projectAdminRaw, requireFeature, type ProjectEnv, type Target } from "./projects.ts";
import { checkConfirmation, checkWriteRequest, csrfToken, protectedEnvs } from "./security.ts";
import { embedScopeProblem, embedUrl, serveEmbed } from "./embed.ts";

export { verifyAccessJwt, authenticate, isAdminEmail, type Principal, type Role } from "./auth.ts";
export { projectAdmin, capabilities, clearCapabilities, clearEnvironments, environment, ENV_TTL_MS, adminTokenKey, LEGACY_ADMIN_FEATURES, type FetcherLike } from "./projects.ts";
export { summarizeArgs, DASHBOARD_DDL, type D1Like, type AuditRow } from "./audit.ts";
export { CSRF_HEADER } from "./security.ts";
export { embedCsp, embedUrl, inlineScriptHashes, EMBED_TICKET_TTL_MS } from "./embed.ts";

export interface DashboardEnv extends AuthEnv, ProjectEnv {
  REGISTRY?: D1Like;
  /** Analytics Engine SQL (Account Analytics: Read); also the logs' token when CF_TAIL_TOKEN is not set. */
  CF_API_TOKEN?: string;
  /** Live logs (Workers Tail: Read). */
  CF_TAIL_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  METRICS_DATASET?: string;
  /** Origins allowed to write (comma-separated); default: the dashboard's own. */
  DASHBOARD_ORIGIN?: string;
  /** Environments whose destructive actions need the typed confirmation; default "prod,production". */
  DASHBOARD_PROTECTED_ENVS?: string;
  [k: string]: unknown;
}

export interface Assets {
  html: string;
  js: string;
  css?: string;
}

/** Back-compat name: who the caller is, or the refusal. */
export async function authorize(request: Request, env: DashboardEnv, fetchImpl?: typeof fetch): Promise<{ via: Principal["via"]; who?: string; role: Role } | Response> {
  const p = await authenticate(request, env, fetchImpl);
  if (p instanceof Response) return p;
  return { via: p.via, role: p.role, ...(p.via === "access" ? { who: p.actor } : {}) };
}

// ------------------------------------------------------------------------------------------- routes

const NAME = /^[a-z][a-z0-9-]{0,39}$/;
/** Same rule as the runtime's `isValidShardName`. */
const SHARD = /^[A-Za-z][A-Za-z0-9_]{0,63}:[^\s]{1,190}$/;
/**
 * The key of a kind's sentinel row in the registry's `shards` table (catalog §7.3; the runtime's and the CLI's
 * `SENTINEL_KEY`): not a shard, so never listed, counted or sent to the runtime (review A on #390, A-M1). `IS NOT`, so a
 * row without a key (an older registry's) still counts.
 */
const CATALOG_SENTINEL_KEY = "_ember catalog moved, upgrade the ember CLI";
const LABEL = /^[\w.:@-]{1,80}$/;
const BOOKMARK = /^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{16,}$/i;
/** An app table the dashboard may edit: not internal (`_jobs`...) nor a component's (`rl$buckets`). */
const TABLE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const DOC_ID = /^[A-Za-z0-9_-]{1,200}$/;
/** A dashboard spec's key: `""` (the app's) or a component's install path (`workpool`, `email/rateLimit`). */
const DASHBOARD_KEY = /^(?:[A-Za-z][A-Za-z0-9_]{0,39}(?:\/[A-Za-z][A-Za-z0-9_]{0,39}){0,7})?$/;
/** A function name of the app or a component (`jobs:list`, `@workpool/lib:stats`). */
const FN = /^[A-Za-z0-9_$@./:-]{1,200}$/;
/**
 * An embed block, `<tab id>/<block id>` (block ids are unique only within their tab): each id is the rule of tab and
 * block ids in the spec (`ID` in packages/server/src/dashboard.ts).
 */
const EMBED_AT = /^([a-z][A-Za-z0-9_-]{0,39})\/([a-z][A-Za-z0-9_-]{0,39})$/;
/** Largest `args` of a dashboard query (JSON in the query string), as the runtime's. */
const DASH_ARGS_MAX = 8192;
/** The SQL Explorer: the text kept in the audit log, the row cap, the bound parameters (the runtime's limits). */
const SQL_AUDIT_CHARS = 2048;
/** Largest SQL text (the runtime's SQL_TEXT_MAX): a longer one is refused here, before the project is called. */
const SQL_TEXT_MAX = 100_000;
const SQL_ROWS_MAX = 5000;
const SQL_PARAMS_MAX = 100;
/** Keys (orphans) or ids (stuck rows) per storage cleanup write: the runtime's ORPHAN_DELETE_MAX. */
const ORPHAN_KEYS_MAX = 100;
/** A `.due()` index's table (a component's is `rl$buckets`) or its name, as `GET /api/due` lists them. */
const DUE_NAME = /^[A-Za-z_][A-Za-z0-9_$]{0,199}$/;
/** Ids per `due/retry` (the runtime's DUE_PARKED_PAGE). */
const DUE_IDS_MAX = 500;
/** A due row's id as the runtime takes it: not `DOC_ID`, since a component's has its table's name (`box$items_01...`). */
const isDueId = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 200;
/** An R2 object key as the listing shows it (Ember keys are `f/<b64url shard>/<sha256>` and `t/<b64url shard>/<id>`). */
const OBJECT_KEY = /^[\x21-\x7e]{1,512}$/;
/** `data/list` arguments of admin API level 16 (`id`, range bounds, `search`): older runtimes would ignore them. */
const ROWS_V2 = ["id", "gt", "gte", "lt", "lte", "search"];

interface Ctx {
  request: Request;
  env: DashboardEnv;
  url: URL;
  q: URLSearchParams;
  who: Principal;
  fetch: typeof fetch;
  connectTail: TailConnector;
}

export interface ApiOptions {
  /** Opens the tail WebSocket (tests inject a fake). */
  connectTail?: TailConnector;
}

interface ReadRoute {
  method: "GET";
  path: string;
  role: Role;
  /** Admin endpoint of the project this route needs (checked against its capabilities). */
  feature?: string;
  summary: string;
  run(c: Ctx): Promise<Response>;
}

/** A validated write: where it lands, what the audit log says, what to type to confirm it. */
interface WritePlan {
  /** Overrides the route's audit action (e.g. `function.run_as`). */
  action?: string;
  project: string;
  env: string;
  shard?: string;
  target: string;
  args: unknown;
  /** The audit row's args already serialized (instead of the summary of `args`): see `AuditEntry.argsText`. */
  argsText?: string;
  /** Text the caller types to confirm (destructive actions on protected environments). */
  confirm: string;
  /**
   * Decides, from the project itself, whether this write is destructive and what to type (a dashboard spec's action):
   * runs after the capability check and before the confirmation and the audit row. A Response refuses the write.
   */
  resolve?(c: Ctx, target: Target): Promise<{ destructive: boolean; confirm: string } | Response>;
  run(c: Ctx, target: Target): Promise<Response>;
}

interface WriteRoute {
  method: "POST";
  path: string;
  role: "admin";
  /** Audit action name. */
  action: string;
  destructive: boolean;
  feature: string;
  summary: string;
  /**
   * The body is raw bytes (`application/octet-stream`, a file upload): `plan` gets the query parameters, and `run`
   * reads the bytes from the request.
   */
  binary?: true;
  plan(body: Record<string, unknown>): WritePlan | Response;
}

export type Route = ReadRoute | WriteRoute;

const str = (v: unknown) => (typeof v === "string" ? v : "");

function scope(q: URLSearchParams): { project: string; env: string } | Response {
  const project = q.get("project") ?? "";
  const envName = q.get("env") ?? "";
  if (!NAME.test(project) || !NAME.test(envName)) return err(400, "bad_request", "?project=&env= required");
  return { project, env: envName };
}

function bodyScope(b: Record<string, unknown>, needShard: boolean): { project: string; env: string; shard: string } | Response {
  const project = str(b.project);
  const envName = str(b.env);
  const shard = str(b.shard);
  if (!NAME.test(project) || !NAME.test(envName)) return err(400, "bad_request", "body needs project and env");
  if (needShard && !SHARD.test(shard)) return err(400, "bad_shard", `invalid shard ${JSON.stringify(b.shard)}`);
  return { project, env: envName, shard };
}

/** Resolves ?project&env to its registry entry (404 when unknown) and checks the runtime has `feature`. */
/**
 * The SQL text kept in the audit log: its first SQL_AUDIT_CHARS characters (`…` when cut), fewer when JSON escapes
 * (quotes, backslashes, control characters: up to 6 characters each) would push the entry past MAX_ARGS_TEXT, so
 * the stored `args` is always whole JSON, never cut by the log.
 */
export function sqlForAudit(sql: string): string {
  // Room for the other fields: {"sql":"…","chars":100000,"params":100,"explain":false,"limit":5000}.
  const budget = MAX_ARGS_TEXT - 96;
  let end = Math.min(sql.length, SQL_AUDIT_CHARS);
  while (end > 0 && JSON.stringify(sql.slice(0, end)).length > budget) end = Math.floor(end * 0.9);
  if (end === sql.length) return sql;
  // A surrogate pair is not split.
  if (/[\uD800-\uDBFF]/.test(sql[end - 1] ?? "")) end--;
  return `${sql.slice(0, end)}…`;
}

/** The header of a page that was told to open a shard which the project's catalog does not list (`src/app/api.ts`). */
const UNLISTED_HEADER = "x-ember-unlisted";
const unlisted = (c: Ctx) => (c.request.headers.get(UNLISTED_HEADER) === "1" ? { unlisted: true } : {});

async function targetOf(c: Ctx, feature: string): Promise<{ target: Target } | Response> {
  const s = scope(c.q);
  if (s instanceof Response) return s;
  if (!c.env.REGISTRY) return err(500, "no_registry", "the REGISTRY binding is missing");
  const target = await environment(c.env.REGISTRY, s.project, s.env);
  if (!target) return err(404, "not_found", `${s.project}/${s.env} is not in the registry`);
  const old = await requireFeature(c.env, target, feature, c.fetch);
  return old ?? { target: { ...target, ...unlisted(c) } };
}

/** GET passthrough to a runtime admin endpoint, forwarding only the listed query parameters. */
function adminGet(path: string, feature: string, params: string[], summary: string): ReadRoute {
  return {
    method: "GET",
    path,
    role: "read",
    feature,
    summary,
    async run(c) {
      const t = await targetOf(c, feature);
      if (t instanceof Response) return t;
      const fwd = new URLSearchParams();
      for (const k of params) for (const v of c.q.getAll(k)) fwd.append(k, v);
      return pass(await projectAdmin(c.env, t.target, `/api/_ember/${feature}${fwd.size ? `?${fwd}` : ""}`, c.fetch), t.target, feature);
    },
  };
}

async function analytics(c: Ctx, sql: () => string): Promise<{ data: Array<Record<string, unknown>> } | Response> {
  if (!c.env.CF_API_TOKEN || !c.env.CF_ACCOUNT_ID) return err(412, "metrics_unavailable", "set the CF_API_TOKEN secret (Account Analytics: Read) to query Analytics Engine");
  let text: string;
  try {
    text = sql();
  } catch (e) {
    return err(400, "bad_request", (e as Error).message);
  }
  try {
    return await analyticsSql({ accountId: c.env.CF_ACCOUNT_ID, token: c.env.CF_API_TOKEN, sql: text, fetch: c.fetch });
  } catch (e) {
    return err(502, "analytics_failed", (e as Error).message);
  }
}

const hoursOf = (q: URLSearchParams) => {
  const h = Number(q.get("hours") ?? 24);
  return Number.isFinite(h) && h > 0 ? Math.min(h, 24 * 90) : 24;
};

function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}

/**
 * Document writes (`POST /api/doc/<op>`): forwarded to the runtime's `/api/_ember/data/<op>`, which runs them as
 * mutations. The audit log keeps the table, the ids and the field names, never the values (they are user data).
 */
function docWrite(op: "insert" | "patch" | "replace" | "delete", action: string, destructive: boolean, summary: string): WriteRoute {
  return {
    method: "POST",
    path: `/api/doc/${op}`,
    role: "admin",
    action,
    destructive,
    feature: `data/${op}`,
    summary,
    plan(b) {
      const s = bodyScope(b, true);
      if (s instanceof Response) return s;
      const table = str(b.table);
      if (!TABLE.test(table)) return err(400, "bad_request", "table: an app table (internal and component tables are read-only)");
      const obj = (x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null);
      let forward: Record<string, unknown>;
      let args: Record<string, unknown>;
      let target: string;
      if (op === "delete") {
        const ids = Array.isArray(b.ids) ? b.ids : [];
        if (!ids.length || ids.length > 100 || !ids.every((i): i is string => typeof i === "string" && DOC_ID.test(i))) return err(400, "bad_request", "ids: 1 to 100 document ids");
        forward = { table, ids };
        args = { table, ids };
        target = ids.length === 1 ? ids[0]! : `${ids.length} documents of ${table}`;
      } else {
        const id = str(b.id);
        if (op !== "insert" && !DOC_ID.test(id)) return err(400, "bad_request", "id: a document id");
        const value = obj(op === "patch" ? b.fields : b.doc);
        if (!value) return err(400, "bad_request", `${op === "patch" ? "fields" : "doc"} must be an object`);
        forward = { table, ...(op === "insert" ? {} : { id }), [op === "patch" ? "fields" : "doc"]: value };
        args = { table, ...(op === "insert" ? {} : { id }), fields: Object.keys(value).slice(0, 50) };
        target = op === "insert" ? table : id;
      }
      return {
        ...s,
        target,
        args,
        confirm: table,
        run: async (c, t) => pass(await projectAdmin(c.env, t, `/api/_ember/data/${op}`, c.fetch, { method: "POST", body: { shard: s.shard, ...forward } }), t, `data/${op}`),
      };
    },
  };
}

/** Largest file the dashboard uploads (same limit as the runtime's admin endpoint). */
const UPLOAD_MAX = 25 * 1024 * 1024;

/** A file's bytes passed through as a download that nothing renders (the SPA previews only safe types itself). */
async function passFile(res: Response, target: Target, feature = "files/content"): Promise<Response> {
  if (!res.ok) return pass(res, target, feature);
  const headers: Record<string, string> = {
    "content-type": "application/octet-stream",
    "content-disposition": "attachment",
    "content-security-policy": "default-src 'none'; sandbox",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    "x-ember-content-type": (res.headers.get("x-ember-content-type") ?? "").replace(/[^\w./+-]/g, "").slice(0, 100),
  };
  const len = res.headers.get("content-length");
  if (len && /^\d+$/.test(len)) headers["content-length"] = len;
  return new Response(res.body, { headers });
}

/**
 * One function of a project's dashboard spec (`GET /api/_ember/dashboards`), or why it cannot run from the dashboard.
 * With `embed` (a write from an embed block's page): that tab's block must be an embed that lists the function.
 */
async function dashboardFunction(c: Ctx, target: Target, key: string, fn: string, embed?: { tab: string; block: string }): Promise<{ type: string; destructive: boolean } | Response> {
  const res = await projectAdmin(c.env, target, "/api/_ember/dashboards", c.fetch);
  if (!res.ok) return pass(res, target, "dashboards");
  let specs: Array<{ key?: unknown; functions?: Record<string, { type?: unknown; destructive?: unknown }>; tabs?: Array<{ id?: unknown; blocks?: Array<{ kind?: unknown; id?: unknown; functions?: unknown }> }> }>;
  try {
    const b = (await res.json()) as { dashboards?: unknown };
    specs = Array.isArray(b.dashboards) ? (b.dashboards as typeof specs) : [];
  } catch {
    return err(502, "bad_upstream", `${target.worker} answered dashboards with something that is not JSON`);
  }
  const spec = specs.find((d) => d.key === key);
  if (!spec) return err(404, "unknown_dashboard", `${target.project}/${target.env} has no dashboard ${JSON.stringify(key)}`);
  const f = spec.functions && Object.hasOwn(spec.functions, fn) ? spec.functions[fn] : undefined;
  if (!f) return err(403, "not_in_dashboard", `${fn} is not a function this dashboard runs`);
  if (embed !== undefined) {
    // Block ids are unique only within their tab (`b0` in each): the block is looked up in its own tab.
    const tab = Array.isArray(spec.tabs) ? spec.tabs.find((t) => t?.id === embed.tab) : undefined;
    const block = tab && Array.isArray(tab.blocks) ? tab.blocks.find((b) => b?.kind === "embed" && b.id === embed.block) : undefined;
    const allowed = block && block.functions && typeof block.functions === "object" ? Object.values(block.functions as Record<string, unknown>) : [];
    if (!allowed.includes(fn)) return err(403, "not_in_dashboard", `${fn} is not a function the embed block ${JSON.stringify(`${embed.tab}/${embed.block}`)} lets its page call`);
  }
  return { type: typeof f.type === "string" ? f.type : "", destructive: f.destructive === true };
}

export const ROUTES: Route[] = [
  {
    method: "GET",
    path: "/api/me",
    role: "read",
    summary: "who is signed in, their role, the CSRF token for writes, what is configured",
    async run(c) {
      const csrf = c.env.REGISTRY ? await csrfToken(c.env.REGISTRY, c.who).catch(() => null) : null;
      return json({
        ok: true,
        via: c.who.via,
        who: c.who.via === "access" ? c.who.actor : null,
        actor: c.who.actor,
        role: c.who.role,
        csrf,
        metrics: !!(c.env.CF_API_TOKEN && c.env.CF_ACCOUNT_ID),
        access: accessConfigured(c.env),
        protectedEnvs: protectedEnvs(c.env),
      });
    },
  },
  {
    method: "GET",
    path: "/api/projects",
    role: "read",
    summary: "projects, environments and domains of the registry",
    async run(c) {
      const db = c.env.REGISTRY!;
      // One round trip (D1 batch) for the three lists; last deploy and shard count as grouped aggregates joined once,
      // not two correlated subqueries per environment.
      const [projects, envs, domains] = await allOf(db, [
        db.prepare("SELECT name, repo, created_at, updated_at FROM projects ORDER BY name").bind(),
        db
          .prepare(
            "SELECT e.project, e.env, e.worker, e.url, e.schema_version, e.version_id, e.updated_at, d.last_deploy, COALESCE(s.shards, 0) AS shards " +
              "FROM environments e " +
              "LEFT JOIN (SELECT project, env, MAX(at) AS last_deploy FROM deployments GROUP BY project, env) d ON d.project = e.project AND d.env = e.env " +
              "LEFT JOIN (SELECT project, env, COUNT(*) AS shards FROM shards WHERE key IS NOT ? GROUP BY project, env) s ON s.project = e.project AND s.env = e.env " +
              "ORDER BY e.project, e.env",
          )
          .bind(CATALOG_SENTINEL_KEY),
        db.prepare("SELECT host, project, env, kind FROM domains ORDER BY host").bind(),
      ]);
      const byProject = (rows: Array<Record<string, unknown>> = []) => {
        const m = new Map<unknown, Array<Record<string, unknown>>>();
        for (const r of rows) {
          const list = m.get(r.project);
          if (list) list.push(r);
          else m.set(r.project, [r]);
        }
        return m;
      };
      const envsOf = byProject(envs);
      const domainsOf = byProject(domains);
      return json({ ok: true, projects: (projects ?? []).map((p) => ({ ...p, envs: envsOf.get(p.name) ?? [], domains: domainsOf.get(p.name) ?? [] })) });
    },
  },
  {
    method: "GET",
    path: "/api/deployments",
    role: "read",
    summary: "deployments (?project&env optional)",
    async run(c) {
      const project = c.q.get("project");
      const envName = c.q.get("env");
      if ((project && !NAME.test(project)) || (envName && !NAME.test(envName))) return err(400, "bad_request", "invalid project or env");
      const where = project ? (envName ? "WHERE project = ? AND env = ?" : "WHERE project = ?") : "";
      const params = [project, envName].filter((x): x is string => !!x);
      const rows = (await c.env.REGISTRY!.prepare(`SELECT * FROM deployments ${where} ORDER BY at DESC LIMIT 100`).bind(...params).all()).results;
      return json({ ok: true, deployments: rows });
    },
  },
  {
    method: "GET",
    path: "/api/shards",
    role: "read",
    summary: "the shard catalog and the deployed schema (?q= filters by name; &status=1 adds the live status of the first 50, on demand)",
    async run(c) {
      const s = scope(c.q);
      if (s instanceof Response) return s;
      const name = (c.q.get("q") ?? "").trim();
      const term = name.slice(0, 100);
      const filter = term ? " AND shard LIKE ? ESCAPE '\\'" : "";
      // (The name itself first: the 500 largest can leave it out.)
      const params: unknown[] = [s.project, s.env, CATALOG_SENTINEL_KEY, ...(term ? [`%${likeEscape(term)}%`] : []), name];
      const db = c.env.REGISTRY!;
      // The catalog only (D1): no shard is woken up. The live status (`status=1`) asks the project, which wakes each
      // shard it names (up to 50 Durable Objects): the SPA asks for it only on demand (a button), never per keystroke.
      const [rows, envRow] = await allOf(db, [
        db.prepare(`SELECT * FROM shards WHERE project = ? AND env = ? AND key IS NOT ?${filter} ORDER BY shard = ? DESC, db_size DESC LIMIT 500`).bind(...params),
        db.prepare("SELECT schema_version FROM environments WHERE project = ? AND env = ?").bind(s.project, s.env),
      ]);
      const shards = (rows ?? []) as Array<Record<string, unknown> & { shard: string }>;
      const expected = (envRow?.[0]?.schema_version as string | null | undefined) ?? null;
      let status: unknown = null;
      if (c.q.get("status") === "1" && shards.length) {
        const target = await environment(db, s.project, s.env);
        if (target) {
          const qs = new URLSearchParams();
          for (const r of shards.slice(0, 50)) qs.append("shard", r.shard);
          // (The registry lists them.)
          const res = await projectAdmin(c.env, { ...target, unlisted: true }, `/api/_ember/status?${qs}`, c.fetch);
          status = res.ok ? await res.json() : { ok: false, status: res.status, error: (await res.text()).slice(0, 500) };
        }
      }
      return json({ ok: true, shards, expected, status });
    },
  },
  adminGet("/api/shards/exists", "shards/exists", ["shard"], "whether the app declares the shard's kind, and whether the catalog has the shard (null: it could not say); makes nothing"),
  adminGet("/api/status", "status", ["shard"], "live shard status: schema version, migrations, staged indexes"),
  adminGet("/api/crons", "crons", [], "crons and their System state"),
  adminGet("/api/data", "data", ["shard", "table", "cursor", "limit", "jobs"], "tables of a shard, or a page of one (read-only; `jobs=open|done` filters `_jobs`)"),
  adminGet("/api/inspect", "inspect", ["shard"], "one shard's live counters (re-runs, subscriptions, SQL)"),
  adminGet("/api/blobs", "blobs", ["shard"], "how many bodies of v.blob() fields each table of a shard has, and their bytes (reads up to 100,000 rows: on demand)"),
  {
    method: "GET",
    path: "/api/blobs/body",
    role: "read",
    feature: "blobs/body",
    summary: "the content of a v.blob() field, always as an attachment (text or bytes in x-ember-content-type)",
    async run(c) {
      const t = await targetOf(c, "blobs/body");
      if (t instanceof Response) return t;
      const shard = c.q.get("shard") ?? "";
      const id = c.q.get("id") ?? "";
      if (!SHARD.test(shard) || !DOC_ID.test(id)) return err(400, "bad_request", "?shard=&id= required");
      return passFile(await projectAdmin(c.env, t.target, `/api/_ember/blobs/body?${new URLSearchParams({ shard, id })}`, c.fetch), t.target, "blobs/body");
    },
  },
  adminGet("/api/bookmarks", "bookmarks", ["shard"], "point-in-time bookmarks of a shard"),
  adminGet("/api/schema", "schema", [], "the app's tables: document shape and indexes"),
  adminGet("/api/fn/list", "functions", [], "the app's functions: type, visibility, args shape, shard, sensitive"),
  {
    method: "GET",
    path: "/api/env",
    role: "read",
    feature: "env",
    summary: "the project Worker's variable and secret names (managed ones marked); values only through /api/env/reveal",
    async run(c) {
      const t = await targetOf(c, "env");
      if (t instanceof Response) return t;
      return pass(await projectAdmin(c.env, t.target, "/api/_ember/env", c.fetch), t.target, "env");
    },
  },
  {
    method: "GET",
    path: "/api/users",
    role: "read",
    feature: "auth/users",
    summary: "users of the project's Auth DO (?q= email or name, ?cursor= offset, or at N Auth shards the answer's opaque `next`, ?shard= one shard); never credentials",
    async run(c) {
      const t = await targetOf(c, "auth/users");
      if (t instanceof Response) return t;
      // An opaque cursor or a shard needs a runtime that takes them (level 37): an older one reads the cursor as offset 0,
      // so "Next" would show the first page again (#217 c6b review A m3). Refused, naming the update, instead.
      // Fail closed: capabilities that cannot be read forward no cursor either (re-check B nit 2).
      if (c.q.has("shard") || /[^\d]/.test(c.q.get("cursor") ?? "")) {
        const caps = await probeCapabilities(c.env, t.target, c.fetch);
        if (!("caps" in caps)) return caps.error;
        if (!caps.caps.features.includes("auth/users-cursor")) return outdated(t.target, "auth/users-cursor");
      }
      const fwd = new URLSearchParams();
      // The cursor at N Auth shards holds each shard's position (64 at most): up to 8 KiB.
      for (const k of ["q", "cursor", "limit", "shard"]) for (const v of c.q.getAll(k)) fwd.append(k, v.slice(0, k === "cursor" ? 8192 : 100));
      return pass(await projectAdmin(c.env, t.target, `/api/_ember/auth/users${fwd.size ? `?${fwd}` : ""}`, c.fetch), t.target, "auth/users");
    },
  },
  {
    method: "GET",
    path: "/api/users/sessions",
    role: "read",
    feature: "auth/sessions",
    summary: "a user's sessions (never their tokens)",
    async run(c) {
      const t = await targetOf(c, "auth/sessions");
      if (t instanceof Response) return t;
      const user = c.q.get("user") ?? "";
      if (!DOC_ID.test(user)) return err(400, "bad_request", "?user= required");
      return pass(await projectAdmin(c.env, t.target, `/api/_ember/auth/sessions?${new URLSearchParams({ user })}`, c.fetch), t.target, "auth/sessions");
    },
  },
  {
    method: "POST",
    path: "/api/env/reveal",
    role: "admin",
    action: "env.reveal",
    destructive: false,
    feature: "env/reveal",
    summary: "read one secret's value (EMBER_* refused by the project); audited by name, the value never stored",
    plan(b) {
      const s = bodyScope(b, false);
      if (s instanceof Response) return s;
      const name = str(b.name);
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(name)) return err(400, "bad_request", "name: a variable name");
      return {
        ...s,
        target: name,
        args: { name },
        confirm: name,
        run: async (c, t) => pass(await projectAdmin(c.env, t, "/api/_ember/env/reveal", c.fetch, { method: "POST", body: { name } }), t, "env/reveal"),
      };
    },
  },
  {
    method: "POST",
    path: "/api/keys/rotate",
    role: "admin",
    action: "keys.rotate",
    destructive: true,
    feature: "keys/rotate",
    summary: "rotate the JWT signing key (no sign-out; confirm with <project>/<env>)",
    plan(b) {
      const s = bodyScope(b, false);
      if (s instanceof Response) return s;
      const name = `${s.project}/${s.env}`;
      return { ...s, target: name, args: { kind: "jwt" }, confirm: name, run: async (c, t) => pass(await projectAdmin(c.env, t, "/api/_ember/keys/rotate", c.fetch, { method: "POST", body: {} }), t, "keys/rotate") };
    },
  },
  {
    method: "POST",
    path: "/api/users/revoke",
    role: "admin",
    action: "session.revoke",
    destructive: false,
    feature: "auth/revoke",
    summary: "end one session (sessionId) or every session of a user; also cuts their live sockets on the catalog's shards",
    plan(b) {
      const s = bodyScope(b, false);
      if (s instanceof Response) return s;
      const userId = str(b.userId);
      // Absent (or null) = every session; present = one, and it must be an id: a malformed one never widens to all.
      const hasSession = b.sessionId !== undefined && b.sessionId !== null;
      const sessionId = hasSession ? (typeof b.sessionId === "string" ? b.sessionId : "") : "";
      if (!DOC_ID.test(userId) || (hasSession && !DOC_ID.test(sessionId))) return err(400, "bad_request", "userId (and sessionId when given) must be ids");
      return {
        ...s,
        ...(sessionId ? {} : { action: "user.sign_out_all" }),
        target: sessionId || userId,
        args: { userId, sessionId: sessionId || null },
        confirm: userId,
        run: async (c, t) => {
          // The shards the user may hold sockets on: the catalog's, busiest first (at most 50).
          const rows = (await c.env.REGISTRY!.prepare("SELECT shard FROM shards WHERE project = ? AND env = ? AND key IS NOT ? ORDER BY last_write DESC LIMIT 50").bind(s.project, s.env, CATALOG_SENTINEL_KEY).all<{ shard: string }>()).results;
          const shards = rows.map((r) => r.shard);
          return pass(await projectAdmin(c.env, t, "/api/_ember/auth/revoke", c.fetch, { method: "POST", body: { userId, ...(sessionId ? { sessionId } : {}), shards } }), t, "auth/revoke");
        },
      };
    },
  },
  {
    method: "GET",
    path: "/api/logs",
    role: "read",
    summary: "live logs (Workers tail, as `ember logs`), relayed as NDJSON; ?fn ?shard ?errors=1 filter",
    async run(c) {
      const s = scope(c.q);
      if (s instanceof Response) return s;
      const token = (typeof c.env.CF_TAIL_TOKEN === "string" && c.env.CF_TAIL_TOKEN) || c.env.CF_API_TOKEN;
      if (!token || !c.env.CF_ACCOUNT_ID) return err(412, "logs_unavailable", "set CF_TAIL_TOKEN (or CF_API_TOKEN) with Workers Tail: Read to stream logs");
      const target = await environment(c.env.REGISTRY!, s.project, s.env);
      if (!target) return err(404, "not_found", `${s.project}/${s.env} is not in the registry`);
      const fn = c.q.get("fn") ?? "";
      const shard = c.q.get("shard") ?? "";
      if (fn.length > 200 || shard.length > 200) return err(400, "bad_request", "filters up to 200 characters");
      try {
        const stream = await relayTail({
          accountId: c.env.CF_ACCOUNT_ID,
          token,
          worker: target.worker,
          filters: { ...(fn ? { fn } : {}), ...(shard ? { shard } : {}), ...(c.q.get("errors") === "1" ? { errors: true } : {}) },
          fetch: c.fetch,
          connect: c.connectTail,
        });
        return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
      } catch (e) {
        const status = (e as { status?: number }).status;
        return err(status === 403 || status === 401 ? 412 : 502, "tail_failed", (e as Error).message);
      }
    },
  },
  {
    method: "GET",
    path: "/api/jobs/history",
    role: "read",
    summary: "recent job runs (scheduled mutations, crons) of an environment (Analytics Engine)",
    async run(c) {
      const s = scope(c.q);
      if (s instanceof Response) return s;
      const r = await analytics(c, () => jobHistorySql({ dataset: c.env.METRICS_DATASET ?? "ember_metrics", ...s, sinceHours: hoursOf(c.q) }));
      return r instanceof Response ? r : json({ ok: true, runs: parseJobHistory(r) });
    },
  },
  {
    method: "GET",
    path: "/api/files",
    role: "read",
    feature: "data",
    summary: "a shard's files (`_files`: id, size, type, state, references), paged",
    async run(c) {
      const t = await targetOf(c, "data");
      if (t instanceof Response) return t;
      const fwd = new URLSearchParams({ table: "_files" });
      for (const k of ["shard", "cursor", "limit"]) for (const v of c.q.getAll(k)) fwd.append(k, v);
      return pass(await projectAdmin(c.env, t.target, `/api/_ember/data?${fwd}`, c.fetch), t.target, "data");
    },
  },
  {
    method: "GET",
    path: "/api/files/content",
    role: "read",
    feature: "files/content",
    summary: "a file's bytes, always as an attachment (the real type in x-ember-content-type)",
    async run(c) {
      const t = await targetOf(c, "files/content");
      if (t instanceof Response) return t;
      const shard = c.q.get("shard") ?? "";
      const id = c.q.get("id") ?? "";
      if (!SHARD.test(shard) || !DOC_ID.test(id)) return err(400, "bad_request", "?shard=&id= required");
      return passFile(await projectAdmin(c.env, t.target, `/api/_ember/files/content?${new URLSearchParams({ shard, id })}`, c.fetch), t.target);
    },
  },
  {
    method: "POST",
    path: "/api/files/upload",
    role: "admin",
    action: "file.upload",
    destructive: false,
    feature: "files/upload",
    binary: true,
    summary: "upload a file to a shard (bytes as application/octet-stream, ?project&env&shard&contentType; up to 25 MiB)",
    plan(b) {
      const s = bodyScope(b, true);
      if (s instanceof Response) return s;
      const type = str(b.contentType).slice(0, 100);
      if (type && !/^[\w.+-]+\/[\w.+-]+$/.test(type)) return err(400, "bad_request", "contentType: type/subtype");
      return {
        ...s,
        target: s.shard,
        args: { contentType: type || null },
        confirm: s.shard,
        run: async (c, t) => {
          const declared = Number(c.request.headers.get("content-length") ?? "0");
          if (declared > UPLOAD_MAX) return err(413, "too_large", `files up to ${UPLOAD_MAX} bytes`);
          const read = await readLimited(c.request.body, UPLOAD_MAX);
          if (!read) return err(413, "too_large", `files up to ${UPLOAD_MAX} bytes`);
          const bytes = read.buffer.slice(read.byteOffset, read.byteOffset + read.byteLength) as ArrayBuffer;
          const qs = new URLSearchParams({ shard: s.shard, ...(type ? { contentType: type } : {}) });
          return pass(await projectAdminRaw(c.env, t, `/api/_ember/files/upload?${qs}`, c.fetch, bytes), t, "files/upload");
        },
      };
    },
  },
  {
    method: "POST",
    path: "/api/files/delete",
    role: "admin",
    action: "file.delete",
    destructive: true,
    feature: "files/delete",
    summary: "delete a file (refused while a document references it; confirm with the file id)",
    plan(b) {
      const s = bodyScope(b, true);
      if (s instanceof Response) return s;
      const id = str(b.id);
      if (!DOC_ID.test(id)) return err(400, "bad_request", "id: a file id");
      return {
        ...s,
        target: id,
        args: { id },
        confirm: id,
        run: async (c, t) => pass(await projectAdmin(c.env, t, `/api/_ember/files/delete?${new URLSearchParams({ shard: s.shard, id })}`, c.fetch, { method: "POST", body: {} }), t, "files/delete"),
      };
    },
  },
  {
    method: "GET",
    path: "/api/files/orphans",
    role: "read",
    feature: "files/orphans",
    summary: "a page of the files bucket's objects that no `_files` row references (?cursor&limit&graceMs; a dry run: never deletes)",
    async run(c) {
      const t = await targetOf(c, "files/orphans");
      if (t instanceof Response) return t;
      const cursor = c.q.get("cursor");
      const limit = c.q.get("limit");
      const grace = c.q.get("graceMs");
      if (cursor !== null && (!cursor || cursor.length > 1024)) return err(400, "bad_request", "cursor: the previous page's cursor");
      if (limit !== null && !/^\d{1,4}$/.test(limit)) return err(400, "bad_request", "limit: an integer");
      if (grace !== null && !/^\d{1,13}$/.test(grace)) return err(400, "bad_request", "graceMs: a non-negative integer");
      // The runtime's sweep is a POST (it can delete): this read always sends `delete: false`.
      const body = { ...(cursor ? { cursor } : {}), ...(limit ? { limit: Number(limit) } : {}), ...(grace ? { graceMs: Number(grace) } : {}), delete: false };
      return pass(await projectAdmin(c.env, t.target, "/api/_ember/files/orphans", c.fetch, { method: "POST", body }), t.target, "files/orphans");
    },
  },
  {
    method: "POST",
    path: "/api/files/orphans/delete",
    role: "admin",
    action: "file.orphans_delete",
    destructive: true,
    feature: "files/orphans/delete",
    summary: "delete orphans picked from the listing (1 to 100 object keys); the project checks each again and never deletes a key a `_files` row has",
    plan(b) {
      const s = bodyScope(b, false);
      if (s instanceof Response) return s;
      const keys = Array.isArray(b.keys) ? b.keys : [];
      if (!keys.length || keys.length > ORPHAN_KEYS_MAX || !keys.every((k): k is string => typeof k === "string" && OBJECT_KEY.test(k))) return err(400, "bad_request", `keys: 1 to ${ORPHAN_KEYS_MAX} object keys`);
      const grace = b.graceMs;
      if (grace !== undefined && (!Number.isSafeInteger(grace) || (grace as number) < 0)) return err(400, "bad_request", "graceMs: a non-negative integer");
      const unique = [...new Set(keys)];
      return {
        ...s,
        target: unique.length === 1 ? unique[0]! : `${unique.length} objects`,
        // Object keys name a shard and a hash, no user data; the first ones are kept (the log's row stays small).
        args: { count: unique.length, keys: unique.slice(0, 10), ...(grace !== undefined ? { graceMs: grace } : {}) },
        confirm: "orphans",
        run: async (c, t) => pass(await projectAdmin(c.env, t, "/api/_ember/files/orphans/delete", c.fetch, { method: "POST", body: { keys: unique, ...(grace !== undefined ? { graceMs: grace } : {}) } }), t, "files/orphans/delete"),
      };
    },
  },
  adminGet("/api/files/stuck", "files/stuck", ["shard", "cursor", "limit", "graceMs"], "a shard's `_files` rows stuck short of ready (failed, abandoned pending) older than the grace period, with totals"),
  {
    method: "POST",
    path: "/api/files/stuck/delete",
    role: "admin",
    action: "file.stuck_delete",
    destructive: true,
    feature: "files/stuck/delete",
    summary: "queue stuck `_files` rows for the shard's GC (1 to 100 ids); the shard refuses referenced, ready or young ones",
    plan(b) {
      const s = bodyScope(b, true);
      if (s instanceof Response) return s;
      const ids = Array.isArray(b.ids) ? b.ids : [];
      if (!ids.length || ids.length > ORPHAN_KEYS_MAX || !ids.every((i): i is string => typeof i === "string" && DOC_ID.test(i))) return err(400, "bad_request", `ids: 1 to ${ORPHAN_KEYS_MAX} file ids`);
      const grace = b.graceMs;
      if (grace !== undefined && (!Number.isSafeInteger(grace) || (grace as number) < 0)) return err(400, "bad_request", "graceMs: a non-negative integer");
      const unique = [...new Set(ids)];
      return {
        ...s,
        target: unique.length === 1 ? unique[0]! : `${unique.length} files`,
        args: { count: unique.length, ids: unique.slice(0, 20), ...(grace !== undefined ? { graceMs: grace } : {}) },
        confirm: s.shard,
        run: async (c, t) => pass(await projectAdmin(c.env, t, "/api/_ember/files/stuck/delete", c.fetch, { method: "POST", body: { shard: s.shard, ids: unique, ...(grace !== undefined ? { graceMs: grace } : {}) } }), t, "files/stuck/delete"),
      };
    },
  },
  adminGet("/api/replicas", "replicas", ["source", "shard"], "cross-shard replication: per source (Auth DO, global:main) the outbox and each target's acked seq, backlog, parked state and last error"),
  {
    method: "POST",
    path: "/api/replicas/resync",
    role: "admin",
    action: "replica.resync",
    destructive: false,
    feature: "replicas/resync",
    summary: "resync one target shard from a replication source (it re-reads the rows the shard should hold and replaces them there)",
    plan(b) {
      const s = bodyScope(b, true);
      if (s instanceof Response) return s;
      const source = b.source === undefined ? null : str(b.source);
      if (source !== null && !LABEL.test(source)) return err(400, "bad_request", "source: a replication source (auth, global:main)");
      return {
        ...s,
        target: s.shard,
        args: { source },
        confirm: s.shard,
        run: async (c, t) => pass(await projectAdmin(c.env, t, "/api/_ember/replicas/resync", c.fetch, { method: "POST", body: { shard: s.shard, ...(source ? { source } : {}) } }), t, "replicas/resync"),
      };
    },
  },
  {
    method: "POST",
    path: "/api/jobs/cancel",
    role: "admin",
    action: "job.cancel",
    destructive: false,
    feature: "jobs/cancel",
    summary: "cancel a pending job (it never runs)",
    plan(b) {
      const s = bodyScope(b, true);
      if (s instanceof Response) return s;
      const id = str(b.id);
      if (!DOC_ID.test(id)) return err(400, "bad_request", "id: a job id");
      return { ...s, target: id, args: { id }, confirm: id, run: async (c, t) => pass(await projectAdmin(c.env, t, "/api/_ember/jobs/cancel", c.fetch, { method: "POST", body: { shard: s.shard, id } }), t, "jobs/cancel") };
    },
  },
  {
    method: "POST",
    path: "/api/jobs/run",
    role: "admin",
    action: "job.run",
    destructive: false,
    feature: "jobs/run",
    summary: "schedule a mutation or action to run now on a shard (re-run a failed job)",
    plan(b) {
      const s = bodyScope(b, true);
      if (s instanceof Response) return s;
      const fn = str(b.fn);
      if (!/^[A-Za-z0-9_$./:-]{1,200}$/.test(fn) || fn.startsWith("_ember:")) return err(400, "bad_request", "fn: a function name");
      const args = b.args === undefined ? {} : b.args;
      if (!args || typeof args !== "object" || Array.isArray(args)) return err(400, "bad_request", "args must be an object");
      return {
        ...s,
        target: fn,
        args: { fn, fields: Object.keys(args as Record<string, unknown>).slice(0, 50) },
        confirm: fn,
        run: async (c, t) => pass(await projectAdmin(c.env, t, "/api/_ember/jobs/run", c.fetch, { method: "POST", body: { shard: s.shard, fn, args } }), t, "jobs/run"),
      };
    },
  },
  adminGet("/api/due", "due", ["shard"], "a shard's `.due()` indexes: next due time, rows due now, retrying, leased and parked, whether each is halted or held"),
  adminGet("/api/due/parked", "due/parked", ["shard", "table", "index", "cursor", "limit"], "a page of one due index's parked rows (id, due time, attempts, last error)"),
  {
    method: "POST",
    path: "/api/due/retry",
    role: "admin",
    action: "due.retry",
    destructive: false,
    feature: "due/retry",
    summary: "deliver parked rows of a due index again, with fresh attempts: 1 to 500 ids, or every parked row without `ids`",
    plan(b) {
      const s = bodyScope(b, true);
      if (s instanceof Response) return s;
      const table = str(b.table);
      const index = str(b.index);
      if (!DUE_NAME.test(table) || !DUE_NAME.test(index)) return err(400, "bad_request", "table and index: a due index, as GET /api/due lists it");
      // `ids` left out means every parked row: a malformed one is refused, never read as absent.
      const ids = b.ids === undefined ? null : Array.isArray(b.ids) ? (b.ids as unknown[]) : [];
      if (ids && (!ids.length || ids.length > DUE_IDS_MAX || !ids.every(isDueId))) return err(400, "bad_request", `ids: 1 to ${DUE_IDS_MAX} row ids (leave it out for every parked row)`);
      const unique = ids && [...new Set(ids)];
      const at = `${table}.${index}`;
      return {
        ...s,
        target: unique?.length === 1 ? `${at} ${String(unique[0])}` : at,
        args: { table, index, ...(unique ? { count: unique.length, ids: unique.slice(0, 20) } : { all: true }) },
        confirm: at,
        run: async (c, t) => pass(await projectAdmin(c.env, t, "/api/_ember/due/retry", c.fetch, { method: "POST", body: { shard: s.shard, table, index, ...(unique ? { ids: unique } : {}) } }), t, "due/retry"),
      };
    },
  },
  {
    method: "POST",
    path: "/api/crons/run",
    role: "admin",
    action: "cron.run",
    destructive: false,
    feature: "crons/run",
    summary: "run a cron now (its job, on its shard, with its args)",
    plan(b) {
      const s = bodyScope(b, false);
      if (s instanceof Response) return s;
      const name = str(b.name);
      if (!name || name.length > 100) return err(400, "bad_request", "name: the cron's name");
      return { ...s, target: name, args: { name }, confirm: name, run: async (c, t) => pass(await projectAdmin(c.env, t, "/api/_ember/crons/run", c.fetch, { method: "POST", body: { name } }), t, "crons/run") };
    },
  },
  adminGet("/api/reactivity", "reactivity", ["shard"], "live subscriptions, shared vs per-user results, re-runs per commit"),
  adminGet("/api/reactivity/profile", "reactivity/profile", ["shard", "key"], "one profiled run of a cached query: rows read vs returned, ember dev advice"),
  {
    method: "GET",
    path: "/api/fn/series",
    role: "read",
    summary: "one function over time: calls, errors, p50/p95, rows (Analytics Engine)",
    async run(c) {
      const s = scope(c.q);
      if (s instanceof Response) return s;
      const hours = hoursOf(c.q);
      const r = await analytics(c, () => functionSeriesSql({ dataset: c.env.METRICS_DATASET ?? "ember_metrics", ...s, fn: c.q.get("fn") ?? "", sinceHours: hours }));
      return r instanceof Response ? r : json({ ok: true, points: parseFunctionSeries(r), bucketMinutes: bucketMinutes(hours) });
    },
  },
  {
    method: "GET",
    path: "/api/fn/errors",
    role: "read",
    summary: "one function's last errors: time, code, shard (Analytics Engine)",
    async run(c) {
      const s = scope(c.q);
      if (s instanceof Response) return s;
      const r = await analytics(c, () => functionErrorsSql({ dataset: c.env.METRICS_DATASET ?? "ember_metrics", ...s, fn: c.q.get("fn") ?? "", sinceHours: hoursOf(c.q) }));
      return r instanceof Response ? r : json({ ok: true, errors: parseFunctionErrors(r) });
    },
  },
  {
    method: "POST",
    path: "/api/fn/run",
    role: "admin",
    action: "function.run",
    destructive: false,
    feature: "run",
    summary: "run a query, mutation or action (internal ones too); `as: { subject, claims? }` runs it as that user (audited as function.run_as)",
    plan(b) {
      const s = bodyScope(b, true);
      if (s instanceof Response) return s;
      const fn = str(b.fn);
      if (!/^[A-Za-z0-9_$./:-]{1,200}$/.test(fn) || fn.startsWith("_ember:")) return err(400, "bad_request", "fn: a function name (module:name)");
      const args = b.args === undefined ? {} : b.args;
      if (!args || typeof args !== "object" || Array.isArray(args)) return err(400, "bad_request", "args must be an object");
      let as: { subject: string; claims?: Record<string, unknown> } | null = null;
      if (b.as !== undefined && b.as !== null) {
        const a = b.as as { subject?: unknown; claims?: unknown };
        if (typeof a !== "object" || typeof a.subject !== "string" || !a.subject || a.subject.length > 200) return err(400, "bad_request", "as: { subject, claims? }");
        if (a.claims !== undefined && (!a.claims || typeof a.claims !== "object" || Array.isArray(a.claims))) return err(400, "bad_request", "as.claims must be an object");
        as = { subject: a.subject, ...(a.claims ? { claims: a.claims as Record<string, unknown> } : {}) };
      }
      return {
        ...s,
        target: fn,
        // Argument values are user data (a message, an email): the log keeps their names only, like document writes.
        args: { fn, fields: Object.keys(args as Record<string, unknown>).slice(0, 50), as: as?.subject ?? null },
        confirm: fn,
        // Acting as someone is its own audit action: easy to find, easy to alert on.
        ...(as ? { action: "function.run_as" } : {}),
        run: async (c, t) => pass(await projectAdmin(c.env, t, "/api/_ember/run", c.fetch, { method: "POST", body: { shard: s.shard, fn, args, ...(as ? { as } : {}) } }), t, "run"),
      };
    },
  },
  adminGet("/api/dash/specs", "dashboards", [], "declarative screens of the app and its components (defineApp/defineComponent({ dashboard }))"),
  {
    method: "GET",
    path: "/api/dash/query",
    role: "read",
    feature: "dashboards/query",
    summary: "run a query a dashboard spec names (?dashboard&fn&shard&args=<json>); any other function is refused by the project",
    async run(c) {
      const t = await targetOf(c, "dashboards/query");
      if (t instanceof Response) return t;
      const dashboard = c.q.get("dashboard") ?? "";
      const fn = c.q.get("fn") ?? "";
      const shard = c.q.get("shard") ?? "";
      const args = c.q.get("args") ?? "{}";
      if (!DASHBOARD_KEY.test(dashboard) || !FN.test(fn)) return err(400, "bad_request", "?dashboard=&fn= required");
      if (shard && !SHARD.test(shard)) return err(400, "bad_shard", `invalid shard ${JSON.stringify(shard)}`);
      if (args.length > DASH_ARGS_MAX) return err(413, "too_large", `args up to ${DASH_ARGS_MAX} characters`);
      const qs = new URLSearchParams({ dashboard, fn, args, ...(shard ? { shard } : {}) });
      return pass(await projectAdmin(c.env, t.target, `/api/_ember/dashboards/query?${qs}`, c.fetch), t.target, "dashboards/query");
    },
  },
  {
    method: "GET",
    path: "/api/dash/embed",
    role: "read",
    feature: "dashboards/embed",
    summary: "a short-lived URL for an embed block's iframe (?dashboard&route): /embed serves the page under a sandbox CSP",
    async run(c) {
      const t = await targetOf(c, "dashboards/embed");
      if (t instanceof Response) return t;
      if (!c.env.REGISTRY) return err(500, "no_registry", "the REGISTRY binding is missing");
      const s = { project: c.q.get("project") ?? "", env: c.q.get("env") ?? "", dashboard: c.q.get("dashboard") ?? "", route: c.q.get("route") ?? "" };
      const bad = embedScopeProblem(s);
      if (bad) return err(400, "bad_request", bad);
      return json({ ok: true, ...(await embedUrl(c.env.REGISTRY, s)) });
    },
  },
  {
    method: "POST",
    path: "/api/dash/run",
    role: "admin",
    action: "dashboard.run",
    // Decided per function by the spec (`resolve`): its destructive actions ask for the typed confirmation.
    destructive: false,
    feature: "dashboards/run",
    summary: "run a mutation or action a dashboard spec names; destructive ones are confirmed with the function's name",
    plan(b) {
      const s = bodyScope(b, true);
      if (s instanceof Response) return s;
      const dashboard = str(b.dashboard);
      const fn = str(b.fn);
      if (!DASHBOARD_KEY.test(dashboard) || typeof b.dashboard !== "string") return err(400, "bad_request", "dashboard: the spec's key (\"\" for the app's, a component's install name)");
      if (!FN.test(fn)) return err(400, "bad_request", "fn: a function the spec names");
      // From an embed block's page (the SPA's bridge, after the person confirmed it): its own audit action, and the
      // block must list the function.
      const embedId = b.embed === undefined ? undefined : str(b.embed);
      const embedAt = embedId === undefined ? undefined : EMBED_AT.exec(embedId);
      if (embedId !== undefined && !embedAt) return err(400, "bad_request", "embed: <tab id>/<block id> of the embed block");
      const embed = embedAt ? { tab: embedAt[1]!, block: embedAt[2]! } : undefined;
      const args = b.args === undefined ? {} : b.args;
      if (!args || typeof args !== "object" || Array.isArray(args)) return err(400, "bad_request", "args must be an object");
      // What to type: the function's own name (`cancelAll` of `@pool/lib:cancelAll`).
      const confirm = fn.slice(fn.lastIndexOf(":") + 1);
      // What `resolve` read: the project runs a destructive function only when told the confirmation was for one, so
      // a deploy that makes it destructive between the two requests is refused (409 dashboard_changed), not run.
      let destructive = false;
      return {
        ...s,
        ...(embed !== undefined ? { action: "dashboard.embed.run" } : {}),
        target: fn,
        // As for the function runner: argument values are user data, the log keeps their names.
        args: { dashboard, fn, ...(embedId !== undefined ? { embed: embedId } : {}), fields: Object.keys(args as Record<string, unknown>).slice(0, 50) },
        confirm,
        async resolve(c, t) {
          const f = await dashboardFunction(c, t, dashboard, fn, embed);
          if (f instanceof Response) return f;
          if (f.type === "query") return err(403, "not_in_dashboard", `${fn} is a query: it runs through /api/dash/query`);
          destructive = f.destructive;
          return { destructive, confirm };
        },
        run: async (c, t) => pass(await projectAdmin(c.env, t, "/api/_ember/dashboards/run", c.fetch, { method: "POST", body: { shard: s.shard, dashboard, fn, args, destructive } }), t, "dashboards/run"),
      };
    },
  },
  {
    method: "GET",
    path: "/api/rows",
    role: "read",
    feature: "data/list",
    summary: "a page of an app table through an index (eq on a prefix of its fields, then gt/gte/lt/lte on the next), asc or desc; `id` gets one document, `search` runs a searchIndex",
    async run(c) {
      // Bounds, a direct get and full-text search are level 16 (feature `sql` marks it): an older runtime would ignore
      // them and answer the unfiltered page, so it is refused as outdated instead.
      const v2 = ROWS_V2.some((k) => c.q.has(k));
      const t = await targetOf(c, v2 ? "sql" : "data/list");
      if (t instanceof Response) return t;
      if (v2) {
        // A runtime whose capabilities could not be read is not sent filters it might ignore (the unfiltered page
        // would read as the answer, an `id` lookup would open another document): its refusal or 502.
        const probe = await probeCapabilities(c.env, t.target, c.fetch);
        if ("error" in probe) return probe.error;
        const old = await requireFeature(c.env, t.target, "data/list", c.fetch);
        if (old) return old;
      }
      const id = c.q.get("id");
      if (id !== null && !DOC_ID.test(id)) return err(400, "bad_request", "id: a document id");
      if ((c.q.get("search") ?? "").length > 1000) return err(400, "bad_request", "search: up to 1000 characters");
      const fwd = new URLSearchParams();
      for (const k of ["shard", "table", "index", "eq", "order", "cursor", "limit", ...ROWS_V2]) for (const v of c.q.getAll(k)) fwd.append(k, v);
      return pass(await projectAdmin(c.env, t.target, `/api/_ember/data/list?${fwd}`, c.fetch), t.target, "data/list");
    },
  },
  {
    method: "POST",
    path: "/api/sql",
    role: "admin",
    action: "sql.run",
    // Read-only (the project refuses anything else, and runs it in a transaction it always aborts): no confirmation.
    destructive: false,
    feature: "sql",
    summary: "one read-only query on a shard's SQLite (SELECT, WITH ... SELECT, EXPLAIN QUERY PLAN), up to 5000 rows; audited with its text (first 2048 characters)",
    plan(b) {
      const s = bodyScope(b, true);
      if (s instanceof Response) return s;
      const sql = typeof b.sql === "string" ? b.sql : "";
      if (!sql.trim()) return err(400, "bad_request", "sql: the query's text");
      if (sql.length > SQL_TEXT_MAX) return err(413, "too_large", `sql: up to ${SQL_TEXT_MAX} characters`);
      if (b.explain !== undefined && typeof b.explain !== "boolean") return err(400, "bad_request", "explain must be a boolean");
      if (b.limit !== undefined && (!Number.isInteger(b.limit) || (b.limit as number) < 1 || (b.limit as number) > SQL_ROWS_MAX)) return err(400, "bad_request", `limit: an integer in 1..${SQL_ROWS_MAX}`);
      const params = b.params === undefined || b.params === null ? [] : b.params;
      if (!Array.isArray(params) || params.length > SQL_PARAMS_MAX || !params.every((p) => p === null || ["string", "number", "boolean"].includes(typeof p))) {
        return err(400, "bad_request", `params: up to ${SQL_PARAMS_MAX} strings, numbers, booleans or nulls`);
      }
      const explain = b.explain === true;
      const limit = b.limit as number | undefined;
      // The text is what was run (the point of the log); parameter values are user data: only their count.
      const text = sqlForAudit(sql);
      return {
        ...s,
        target: s.shard,
        args: { sql: text, params: params.length, explain, limit: limit ?? null },
        argsText: JSON.stringify({ sql: text, ...(text !== sql ? { chars: sql.length } : {}), params: params.length, explain, limit: limit ?? null }),
        confirm: s.shard,
        run: async (c, t) => pass(await projectAdmin(c.env, t, "/api/_ember/sql", c.fetch, { method: "POST", body: { shard: s.shard, sql, params, ...(explain ? { explain } : {}), ...(limit !== undefined ? { limit } : {}) } }), t, "sql"),
      };
    },
  },
  docWrite("insert", "doc.insert", false, "insert a document (validated by the engine)"),
  docWrite("patch", "doc.patch", false, "change fields of a document"),
  docWrite("replace", "doc.replace", false, "replace a document"),
  docWrite("delete", "doc.delete", true, "delete up to 100 documents (all or nothing; confirm with the table name)"),
  {
    method: "GET",
    path: "/api/capabilities",
    role: "read",
    summary: "admin endpoints the project's runtime has (level 1 = before capabilities existed)",
    async run(c) {
      const s = scope(c.q);
      if (s instanceof Response) return s;
      const target = await environment(c.env.REGISTRY!, s.project, s.env);
      if (!target) return err(404, "not_found", `${s.project}/${s.env} is not in the registry`);
      // The project's own refusal passes through (412 no_admin_token, 403 admin_disabled, 401, ...).
      const r = await probeCapabilities(c.env, target, c.fetch);
      return "caps" in r ? json({ ok: true, ...r.caps }) : r.error;
    },
  },
  {
    method: "GET",
    path: "/api/functions",
    role: "read",
    summary: "per-function calls, errors, p50/p95, rows (Analytics Engine); `totals=1` adds the unranked totals by kind",
    async run(c) {
      const project = c.q.get("project") ?? undefined;
      const envName = c.q.get("env") ?? undefined;
      const o = { dataset: c.env.METRICS_DATASET ?? "ember_metrics", ...(project ? { project } : {}), ...(envName ? { env: envName } : {}), sinceHours: hoursOf(c.q) };
      const [r, t] = await Promise.all([analytics(c, () => functionStatsSql(o)), c.q.get("totals") === "1" ? analytics(c, () => functionTotalsSql(o)) : null]);
      if (r instanceof Response) return r;
      if (t instanceof Response) return t;
      return json({ ok: true, functions: parseFunctionStats(r), ...(t ? { totals: parseFunctionTotals(t) } : {}) });
    },
  },
  {
    method: "GET",
    path: "/api/hot-shards",
    role: "read",
    summary: "busiest shards by calls (Analytics Engine)",
    async run(c) {
      const s = scope(c.q);
      if (s instanceof Response) return s;
      const r = await analytics(c, () => shardStatsSql({ dataset: c.env.METRICS_DATASET ?? "ember_metrics", project: s.project, env: s.env, sinceHours: hoursOf(c.q) }));
      return r instanceof Response ? r : json({ ok: true, shards: parseShardStats(r) });
    },
  },
  {
    method: "GET",
    path: "/api/rum",
    role: "read",
    summary: "real-user latency (RUM batches of the clients, Analytics Engine): p50/p95 per metric and per country × shard colo",
    async run(c) {
      const s = scope(c.q);
      if (s instanceof Response) return s;
      const r = await analytics(c, () => rumSql({ dataset: c.env.METRICS_DATASET ?? "ember_metrics", ...s, sinceHours: hoursOf(c.q) }));
      if (r instanceof Response) return r;
      // More groups than the cap: some buckets are missing, so no percentile is honest. Narrower window, then.
      if ((r.data?.length ?? 0) > RUM_MAX_ROWS) return err(422, "too_many_groups", `more than ${RUM_MAX_ROWS} latency groups in this window: pick a shorter one`);
      return json({ ok: true, ...rumAggregate(r) });
    },
  },
  {
    method: "GET",
    path: "/api/cost",
    role: "read",
    summary: "the whole environment's usage by kind and timing (Analytics Engine) and SQLite storage (catalog): the cost estimate's totals",
    async run(c) {
      const s = scope(c.q);
      if (s instanceof Response) return s;
      const r = await analytics(c, () => usageTotalsSql({ dataset: c.env.METRICS_DATASET ?? "ember_metrics", ...s, sinceHours: hoursOf(c.q) }));
      if (r instanceof Response) return r;
      const rows = (await c.env.REGISTRY!.prepare("SELECT COUNT(*) AS shards, COALESCE(SUM(db_size), 0) AS bytes FROM shards WHERE project = ? AND env = ? AND key IS NOT ?").bind(s.project, s.env, CATALOG_SENTINEL_KEY).all<{ shards: number; bytes: number }>()).results;
      return json({ ok: true, usage: parseUsageTotals(r), storage: { shards: Number(rows[0]?.shards) || 0, bytes: Number(rows[0]?.bytes) || 0 } });
    },
  },
  {
    method: "GET",
    path: "/api/audit",
    role: "read",
    summary: "the audit log (?project&env optional, ?before=<id> pages)",
    async run(c) {
      const project = c.q.get("project");
      const envName = c.q.get("env");
      if ((project && !NAME.test(project)) || (envName && !NAME.test(envName))) return err(400, "bad_request", "invalid project or env");
      const before = Number(c.q.get("before") ?? 0);
      const limit = Number(c.q.get("limit") ?? 100);
      const rows = await listAudit(c.env.REGISTRY!, { project, env: envName, before: Number.isSafeInteger(before) && before > 0 ? before : null, limit: Number.isFinite(limit) ? limit : 100 });
      return json({ ok: true, entries: rows, next: rows.length ? rows[rows.length - 1]!.id : null });
    },
  },
  {
    method: "POST",
    path: "/api/bookmark",
    role: "admin",
    action: "bookmark.create",
    destructive: false,
    feature: "bookmark",
    summary: "record a point-in-time bookmark of a shard now",
    plan(b) {
      const s = bodyScope(b, true);
      if (s instanceof Response) return s;
      const label = b.label === undefined || b.label === "" ? "" : str(b.label);
      if (label && !LABEL.test(label)) return err(400, "bad_request", "label: up to 80 of [A-Za-z0-9_.:@-]");
      return {
        ...s,
        target: s.shard,
        args: { label: label || null },
        confirm: s.shard,
        run: async (c, target) => pass(await projectAdmin(c.env, target, "/api/_ember/bookmark", c.fetch, { method: "POST", body: { shard: s.shard, ...(label ? { label } : {}) } }), target, "bookmark"),
      };
    },
  },
  {
    method: "POST",
    path: "/api/restore",
    role: "admin",
    action: "shard.restore",
    destructive: true,
    feature: "restore",
    summary: "restore a shard to a bookmark (undoable: the answer carries the undo bookmark)",
    plan(b) {
      const s = bodyScope(b, true);
      if (s instanceof Response) return s;
      const bookmark = str(b.bookmark).trim();
      if (!BOOKMARK.test(bookmark)) return err(400, "bad_bookmark", "bookmark must look like 0000000a-0000000b-0000000c-<hash>");
      const label = b.label === undefined || b.label === "" ? "" : str(b.label);
      if (label && !LABEL.test(label)) return err(400, "bad_request", "label: up to 80 of [A-Za-z0-9_.:@-]");
      return {
        ...s,
        target: s.shard,
        args: { bookmark, label: label || null },
        confirm: s.shard,
        run: async (c, target) =>
          pass(await projectAdmin(c.env, target, "/api/_ember/restore", c.fetch, { method: "POST", body: { shard: s.shard, bookmark, ...(label ? { label } : {}) } }), target, "restore"),
      };
    },
  },
];

const byPath = new Map<string, Route[]>();
for (const r of ROUTES) byPath.set(r.path, [...(byPath.get(r.path) ?? []), r]);

/**
 * Where a refused write was aimed (from its body, best effort), for the audit log. Only called on a refusal, before
 * anything else reads the body: an accepted write parses it once (`readJsonObject`).
 */
async function attemptOf(route: WriteRoute, request: Request): Promise<AuditEntry> {
  try {
    let b: Record<string, unknown>;
    if (route.binary) b = Object.fromEntries(new URL(request.url).searchParams);
    else {
      // Bounded like an accepted body: a refused caller cannot make the dashboard buffer more than that.
      const bytes = await readLimited(request.body, MAX_BODY_BYTES);
      if (!bytes) return { action: route.action };
      b = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    }
    const pick = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : null);
    // A refused attempt to act as someone is logged as such (the case worth alerting on), like an accepted one.
    const action = route.path === "/api/fn/run" && b.as && typeof b.as === "object" ? "function.run_as" : route.path === "/api/dash/run" && b.embed !== undefined ? "dashboard.embed.run" : route.action;
    return { action, project: pick(b.project, NAME), env: pick(b.env, NAME), shard: pick(b.shard, SHARD) };
  } catch {
    return { action: route.action };
  }
}

/** Runs a write: role, Origin/CSRF, body, capability, confirmation, then audited execution. */
async function write(route: WriteRoute, c: Ctx): Promise<Response> {
  const db = c.env.REGISTRY;
  if (c.who.role !== "admin") {
    const attempt = await attemptOf(route, c.request);
    await auditDenied(db, c.who, attempt, 403, "forbidden");
    return err(403, "forbidden", `${attempt.action} needs the admin role (signed in as ${c.who.actor}, role ${c.who.role})`);
  }
  if (!db) return err(500, "no_registry", "the REGISTRY binding is missing (writes are audited there)");
  const bad = await checkWriteRequest(c.request, c.url, c.env, db, c.who, !!route.binary);
  if (bad) {
    await auditDenied(db, c.who, await attemptOf(route, c.request), bad.res.status, bad.code);
    return bad.res;
  }
  const body = route.binary ? Object.fromEntries(c.q) : await readJsonObject(c.request);
  if (body instanceof Response) return body;
  const plan = route.plan(body);
  if (plan instanceof Response) return plan;
  const found = await environment(db, plan.project, plan.env);
  if (!found) return err(404, "not_found", `${plan.project}/${plan.env} is not in the registry`);
  const target = { ...found, ...unlisted(c) };
  const old = await requireFeature(c.env, target, route.feature, c.fetch);
  if (old) return old;
  let destructive = route.destructive;
  let confirm = plan.confirm;
  if (plan.resolve) {
    let r: Awaited<ReturnType<NonNullable<WritePlan["resolve"]>>>;
    try {
      r = await plan.resolve(c, target);
    } catch (e) {
      // The project did not answer (before any audit row: nothing ran).
      return err(502, "project_unreachable", (e as Error).message);
    }
    if (r instanceof Response) return r;
    ({ destructive, confirm } = r);
  }
  const unconfirmed = checkConfirmation({ destructive, envName: plan.env, protectedEnvs: protectedEnvs(c.env), expected: confirm, sent: body.confirm });
  if (unconfirmed) return unconfirmed;
  const entry: AuditEntry = { action: plan.action ?? route.action, project: plan.project, env: plan.env, shard: plan.shard || null, target: plan.target, args: plan.args, ...(plan.argsText !== undefined ? { argsText: plan.argsText } : {}) };
  let id: number;
  try {
    id = await auditBegin(db, c.who, entry);
  } catch (e) {
    return err(503, "audit_unavailable", `the audit log could not be written, so nothing was done (${(e as Error).message})`);
  }
  let res: Response;
  try {
    res = await plan.run(c, target);
  } catch (e) {
    await auditFinish(db, id, "error", 502, (e as Error).message).catch(() => undefined);
    return err(502, "project_unreachable", (e as Error).message);
  }
  let error: string | null = null;
  if (!res.ok) {
    const text = await res.clone().text();
    try {
      const b = JSON.parse(text) as { error?: { code?: string; message?: string } };
      error = b.error ? `${b.error.code ?? "error"}: ${b.error.message ?? ""}` : text;
    } catch {
      error = text;
    }
  }
  await auditFinish(db, id, res.ok ? "ok" : "error", res.status, error).catch(() => undefined);
  const headers = new Headers(res.headers);
  headers.set("x-ember-audit-id", String(id));
  return new Response(res.body, { status: res.status, headers });
}

export async function handleApi(request: Request, env: DashboardEnv, url: URL, fetchImpl: typeof fetch = fetch, opts: ApiOptions = {}): Promise<Response> {
  const routes = byPath.get(url.pathname);
  // No CORS: preflights and unknown methods get a plain refusal.
  const route = routes?.find((r) => r.method === request.method);
  if (routes && !route) return err(405, "method_not_allowed", `use ${routes.map((r) => r.method).join(" or ")}`);
  if (!route && request.method !== "GET") return err(405, "method_not_allowed", "method not allowed");
  const who = await authenticate(request, env, fetchImpl);
  if (who instanceof Response) return who;
  if (!route) return err(404, "not_found", "not found");
  if (!env.REGISTRY && route.path !== "/api/me") return err(500, "no_registry", "the REGISTRY binding is missing");
  // Every write needs the dashboard's tables (its audit row, or its denial's): if they cannot be created, the write is
  // refused with 503 `audit_unavailable` before any other check (role, Origin/CSRF, ...), as before the DDL became
  // lazy. Reads skip the DDL: what reads the tables (the audit list, the CSRF key) creates them on first use.
  if (env.REGISTRY && route.method !== "GET") {
    try {
      await ensureTables(env.REGISTRY);
    } catch (e) {
      return err(503, "audit_unavailable", `the dashboard tables could not be created (${(e as Error).message})`);
    }
  }
  const c: Ctx = { request, env, url, q: url.searchParams, who, fetch: fetchImpl, connectTail: opts.connectTail ?? workersTailConnector };
  if (route.method === "POST") return write(route, c);
  if (route.role === "admin" && who.role !== "admin") return err(403, "forbidden", "needs the admin role");
  return route.run(c);
}

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
};

/**
 * The SPA's CSP: own scripts and styles only, no inline code, no framing, API calls to the same origin. `blob:` images
 * are the file previews the SPA builds itself, only for raster image types (never SVG or HTML). `frame-src 'self'`:
 * embed blocks' pages (`/embed`, served sandboxed under their own CSP: embed.ts).
 */
export const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** A strong validator for an asset's text (SHA-256, first 16 bytes, base64url). */
async function etagOf(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return `"${b64url(digest.subarray(0, 16))}"`;
}

/** `If-None-Match` lists `etag` (or `*`); weak comparison, as RFC 9110 asks for this header. */
function notModified(request: Request, etag: string): boolean {
  const inm = request.headers.get("if-none-match");
  if (!inm) return false;
  return inm.split(",").some((t) => {
    const v = t.trim();
    return v === "*" || v.replace(/^W\//, "") === etag;
  });
}

/**
 * `/app.js` and `/app.css`: `no-cache` (always revalidated, so a new build shows up at once) with an ETag, so a
 * reload costs a 304 instead of the bundle. Hashed once per dashboard instance (per isolate and build).
 */
function staticAsset(text: string, type: string) {
  // The resolved value only (no promise shared across requests); two first requests at once both hash, harmlessly.
  let etag: string | null = null;
  return async (request: Request): Promise<Response> => {
    const tag = (etag ??= await etagOf(text));
    const headers = { "content-type": type, "cache-control": "no-cache", etag: tag, ...SECURITY_HEADERS };
    if (notModified(request, tag)) return new Response(null, { status: 304, headers });
    return new Response(request.method === "HEAD" ? null : text, { headers });
  };
}

export function createDashboard(assets: Assets, opts: ApiOptions & { fetch?: typeof fetch } = {}) {
  const js = staticAsset(assets.js, "text/javascript; charset=utf-8");
  const css = assets.css ? staticAsset(assets.css, "text/css; charset=utf-8") : null;
  return {
    async fetch(request: Request, env: DashboardEnv): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/api/")) return handleApi(request, env, url, opts.fetch ?? fetch, opts);
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed", { status: 405, headers: SECURITY_HEADERS });
      if (url.pathname.startsWith("/embed/")) return serveEmbed(request, env, url, opts.fetch ?? fetch);
      if (url.pathname === "/app.js") return js(request);
      if (url.pathname === "/app.css" && css) return css(request);
      return new Response(assets.html, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "content-security-policy": CSP, ...SECURITY_HEADERS },
      });
    },
  };
}
