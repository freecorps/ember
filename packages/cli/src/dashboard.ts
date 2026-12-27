// `ember dashboard deploy [--name ember-dashboard]` (PLAN §21): builds the Ember Dashboard (apps/dashboard: SPA bundled
// with esbuild + its Worker, assets inlined in the module — no static-assets upload; the published CLI ships both
// prebuilt in dist/dashboard/) and uploads it into the user's account. Bindings: REGISTRY (D1 account registry), one service binding per registered project Worker (admin
// endpoints without a public hop), CF_ACCOUNT_ID / METRICS_DATASET vars.
// Secrets (only sent when provided; otherwise kept from the previous upload by keep_bindings):
//   DASHBOARD_TOKEN    EMBER_DASHBOARD_TOKEN, else generated on the first deploy and printed once
//   EMBER_ADMIN_TOKEN  EMBER_ADMIN_TOKEN (the projects' admin token)
//   CF_API_TOKEN       EMBER_ANALYTICS_TOKEN (Account Analytics: Read; enables the functions page)
//   CF_TAIL_TOKEN      EMBER_TAIL_TOKEN (Workers Tail: Read; live logs — CF_API_TOKEN is used when it has that too)
// Cloudflare Access: --access-team <team>.cloudflareaccess.com --access-aud <AUD tag> (recommended in front of it).
// Roles (docs/design/contracts.md "Dashboard"): the dashboard token is admin; Access users are read-only unless listed in
// DASHBOARD_ADMINS (--admin <email|@domain>, default the --access-email list). Settings that are plain vars
// (Access, admins, protected environments, allowed origin) are kept from the previous upload when not given again:
// a redeploy never silently drops Access or demotes an admin.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import * as esbuild from "esbuild";
import { WORKER_BUILD_OPTIONS } from "./build.ts";
import { CloudflareApiError, listed, type CfClient } from "./deploy/cf.ts";
import { workerForm } from "./deploy/index.ts";
import { DEFAULT_METRICS_DATASET, type Binding, type WorkerMetadata } from "./deploy/plan.ts";
import { adminTokenKey } from "@freecorps/ember-dashboard/projects";
import { PREVIEW_PREFIX } from "./config.ts";
import type { D1Registry } from "./registry.ts";
import { CLI_ROOT, FROM_SOURCE, SOURCE_CONDITIONS } from "./source.ts";

export const DEFAULT_DASHBOARD_NAME = "ember-dashboard";

export function dashboardDir(): string {
  return dirname(createRequire(import.meta.url).resolve("@freecorps/ember-dashboard/package.json"));
}

/** Prebuilt dashboard shipped in the published CLI (`bun run build` writes it; see scripts/build.ts). */
export const PREBUILT_DASHBOARD_DIR = join(CLI_ROOT, "dist", "dashboard");

export interface DashboardBuild {
  code: string;
  bytes: number;
  assets: { html: number; js: number; css: number };
}

/** The SPA bundle, its stylesheet and the dashboard Worker module that serves them. */
export interface DashboardSources {
  js: string;
  css: string;
  /** Absolute path of the module exporting `createDashboard` (apps/dashboard/src/worker.ts, or its prebuilt JS). */
  worker: string;
}

export const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Ember Dashboard</title>
    <link rel="stylesheet" href="/app.css" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/app.js"></script>
  </body>
</html>
`;

/** Bundles the SPA from the apps/dashboard sources (monorepo, and the CLI build that prebuilds it). */
export async function dashboardFromSource(dir = dashboardDir()): Promise<DashboardSources> {
  const spa = await esbuild.build({
    entryPoints: [join(dir, "src/app/main.tsx")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    minify: true,
    // (esbuild leaves "module" out once there is a list.)
    conditions: [...SOURCE_CONDITIONS, "module"],
    define: { "process.env.NODE_ENV": '"production"' },
    absWorkingDir: dir,
    logLevel: "silent",
  });
  const js = spa.outputFiles[0]!.text;
  const css = readFileSync(join(dir, "src/app/style.css"), "utf8");
  return { js, css, worker: join(dir, "src/worker.ts") };
}

/** Published CLI: the prebuilt SPA and Worker from `dist/dashboard/` (the CLI does not depend on apps/dashboard). */
export function prebuiltDashboard(dir = PREBUILT_DASHBOARD_DIR): DashboardSources | null {
  const worker = join(dir, "worker.js");
  if (!existsSync(worker)) return null;
  const missing = ["app.js", "app.css"].filter((f) => !existsSync(join(dir, f)));
  if (missing.length) throw new Error(`the prebuilt dashboard in ${dir} is incomplete (missing ${missing.join(", ")}); reinstall @freecorps/ember-cli`);
  return { js: readFileSync(join(dir, "app.js"), "utf8"), css: readFileSync(join(dir, "app.css"), "utf8"), worker };
}

/**
 * The dashboard Worker module (SPA inlined; no static-assets upload). `dir` builds from that apps/dashboard checkout;
 * otherwise the sources are used inside the monorepo and the prebuilt copy from the published package.
 */
export async function buildDashboard(dir?: string): Promise<DashboardBuild> {
  const src = (!dir && !FROM_SOURCE ? prebuiltDashboard() : null) ?? (await dashboardFromSource(dir));
  const entry = [
    `import { createDashboard } from ${JSON.stringify(src.worker.split("\\").join("/"))};`,
    `export default createDashboard({ html: ${JSON.stringify(DASHBOARD_HTML)}, js: ${JSON.stringify(src.js)}, css: ${JSON.stringify(src.css)} });`,
  ].join("\n");
  const out = await esbuild.build({
    ...WORKER_BUILD_OPTIONS,
    stdin: { contents: entry, resolveDir: dirname(src.worker), sourcefile: "dashboard-entry.js", loader: "js" },
    write: false,
    minify: true,
    absWorkingDir: dirname(src.worker),
  });
  const code = out.outputFiles[0]!.text;
  return { code, bytes: Buffer.byteLength(code), assets: { html: DASHBOARD_HTML.length, js: src.js.length, css: src.css.length } };
}

export interface DashboardDeployOptions {
  name?: string;
  registry: D1Registry;
  build?: DashboardBuild;
  accessTeam?: string;
  accessAud?: string;
  dataset?: string;
  /** Default: EMBER_DASHBOARD_TOKEN, else generated when this upload creates the Worker (never on a redeploy). */
  dashboardToken?: string;
  adminToken?: string;
  analyticsToken?: string;
  /** Workers Tail: Read, for live logs (default EMBER_TAIL_TOKEN). */
  tailToken?: string;
  compatibilityDate?: string;
  /** DASHBOARD_ADMINS: Access emails (or `@domain`, `*`) with the admin role. */
  admins?: string[];
  /** DASHBOARD_PROTECTED_ENVS (default prod,production on the Worker). */
  protectedEnvs?: string[];
  /** More secrets to upload (per-project admin tokens: `adminTokenKey(worker)`). */
  extraSecrets?: Record<string, string>;
  /** Workers to leave out of the service bindings (a project env being destroyed). */
  exclude?: string[];
  /** Workers linked explicitly by this deploy (a `preview-*` environment deployed with `--dashboard`). */
  include?: string[];
  /** Never generate DASHBOARD_TOKEN (Cloudflare Access only). */
  noToken?: boolean;
  /** Skip the upload when the build, the bound Workers and the given settings are what the Worker already has. */
  skipUnchanged?: boolean;
  log?: (l: string) => void;
}

/** Plain-text settings of the dashboard Worker that survive a redeploy that does not pass them. */
export const KEPT_DASHBOARD_VARS = ["ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "DASHBOARD_ADMINS", "DASHBOARD_PROTECTED_ENVS", "DASHBOARD_ORIGIN"] as const;

/**
 * The dashboard Worker's current plain_text bindings: none when it does not exist yet (404). Any other failure aborts
 * the deploy: uploading without them would drop Access and the admin list.
 */
async function currentVars(client: CfClient, name: string): Promise<Record<string, string> | null> {
  const r = await client.request<{ bindings?: Array<{ type: string; name: string; text?: string }> }>("GET", `/workers/scripts/${name}/settings`);
  if (!r.success && (r.status === 404 || r.errors.some((e) => e.code === 10007))) return null;
  if (!r.success) throw new CloudflareApiError(`GET /workers/scripts/${name}/settings (needed to keep the dashboard's Access and role settings)`, r.status, r.errors);
  const out: Record<string, string> = {};
  for (const b of listed(r.result?.bindings, `GET /workers/scripts/${name}/settings`)) if (b.type === "plain_text" && typeof b.text === "string") out[b.name] = b.text;
  return out;
}

export interface DashboardDeployResult {
  name: string;
  url: string | null;
  /** Set only when the token was generated by this deploy (show it once). */
  generatedToken: string | null;
  /** `skipUnchanged` found nothing to change: nothing was uploaded. */
  skipped: boolean;
  services: string[];
  bytes: number;
}

/** Service binding names for the registry's Workers that exist in the account. */
export async function projectServices(client: CfClient, registry: D1Registry, o: { linked?: (worker: string) => boolean } = {}): Promise<Array<{ worker: string; binding: string }>> {
  const scripts = new Set((await client.call<Array<{ id: string }>>("GET", "/workers/scripts")).map((s) => s.id));
  const envs = await registry.exec("SELECT worker, env FROM environments ORDER BY project, env");
  return envs
    .filter((e) => scripts.has(String(e.worker)))
    // A preview environment (one per branch) is bound only once it was linked explicitly (`--dashboard`): its Worker
    // existing is not enough, or every dashboard deploy would bind every branch.
    .filter((e) => !String(e.env).startsWith(PREVIEW_PREFIX) || (o.linked?.(String(e.worker)) ?? false))
    .map((e) => String(e.worker))
    .slice(0, 200)
    .map((worker, i) => ({ worker, binding: `EMBER_SVC_${i}` }));
}

export async function deployDashboard(client: CfClient, o: DashboardDeployOptions): Promise<DashboardDeployResult> {
  const log = o.log ?? ((l: string) => console.log(l));
  const name = o.name ?? DEFAULT_DASHBOARD_NAME;
  const build = o.build ?? (await buildDashboard());
  const existing = await client.request<Array<{ name: string }>>("GET", `/workers/scripts/${name}/secrets`);
  const secrets = new Set(existing.success ? listed(existing.result, `GET /workers/scripts/${name}/secrets`).map((s) => s.name) : []);

  const current = await currentVars(client, name);
  const before = current ?? {};
  let bound: Record<string, unknown> = {};
  try {
    bound = JSON.parse(before.EMBER_SERVICES ?? "{}") as Record<string, unknown>;
  } catch {
    bound = {};
  }
  // Linked: bound already, linked by this deploy, or holding its own admin token on the dashboard.
  const linked = (worker: string) => Object.hasOwn(bound, worker) || !!o.include?.includes(worker) || secrets.has(adminTokenKey(worker)) || Object.hasOwn(o.extraSecrets ?? {}, adminTokenKey(worker));
  const services = (await projectServices(client, o.registry, { linked })).filter((s) => !o.exclude?.includes(s.worker)).map((s, i) => ({ ...s, binding: `EMBER_SVC_${i}` }));
  const buildId = createHash("sha256").update(build.code).digest("hex").slice(0, 16);
  const vars: Record<string, string> = {};
  for (const k of KEPT_DASHBOARD_VARS) if (before[k] !== undefined) vars[k] = before[k];
  if (o.accessTeam) vars.ACCESS_TEAM_DOMAIN = o.accessTeam;
  if (o.accessAud) vars.ACCESS_AUD = o.accessAud;
  // undefined keeps the previous value; an empty list clears it (no Access admins; no protected environment).
  if (o.admins) {
    if (o.admins.length) vars.DASHBOARD_ADMINS = o.admins.join(",");
    else delete vars.DASHBOARD_ADMINS;
  }
  if (o.protectedEnvs) vars.DASHBOARD_PROTECTED_ENVS = o.protectedEnvs.join(",");
  const sec: Record<string, string> = {};
  let generatedToken: string | null = null;
  const dashToken = o.dashboardToken ?? process.env.EMBER_DASHBOARD_TOKEN;
  if (dashToken) sec.DASHBOARD_TOKEN = dashToken;
  // Only when this upload creates the Worker: an existing one without a token signs in through Access only, and a
  // redeploy must not mint a login nobody is shown (`ember dashboard token` adds one on purpose).
  else if (!current && !o.noToken) sec.DASHBOARD_TOKEN = generatedToken = randomBytes(24).toString("base64url");
  for (const [k, v] of Object.entries(o.extraSecrets ?? {})) sec[k] = v;
  const admin = o.adminToken ?? process.env.EMBER_ADMIN_TOKEN;
  if (admin) sec.EMBER_ADMIN_TOKEN = admin;
  const analytics = o.analyticsToken ?? process.env.EMBER_ANALYTICS_TOKEN;
  if (analytics) sec.CF_API_TOKEN = analytics;
  const tail = o.tailToken ?? process.env.EMBER_TAIL_TOKEN;
  if (tail) sec.CF_TAIL_TOKEN = tail;

  const servicesText = JSON.stringify(Object.fromEntries(services.map((s) => [s.worker, s.binding])));
  if (o.skipUnchanged && !Object.keys(sec).length && before.DASHBOARD_BUILD === buildId && before.EMBER_SERVICES === servicesText && KEPT_DASHBOARD_VARS.every((k) => before[k] === vars[k])) {
    return { name, url: null, generatedToken: null, skipped: true, services: services.map((s) => s.worker), bytes: build.bytes };
  }

  const bindings: Binding[] = [
    { type: "d1", name: "REGISTRY", id: o.registry.databaseId },
    { type: "plain_text", name: "CF_ACCOUNT_ID", text: client.accountId },
    { type: "plain_text", name: "METRICS_DATASET", text: o.dataset ?? process.env.EMBER_METRICS_DATASET ?? DEFAULT_METRICS_DATASET },
    { type: "plain_text", name: "EMBER_SERVICES", text: servicesText },
    { type: "plain_text", name: "DASHBOARD_BUILD", text: buildId },
    ...services.map((s): Binding => ({ type: "service", name: s.binding, service: s.worker })),
    ...Object.entries(vars).map(([n, text]): Binding => ({ type: "plain_text", name: n, text })),
    ...Object.entries(sec).map(([n, text]): Binding => ({ type: "secret_text", name: n, text })),
  ];
  const metadata: WorkerMetadata = {
    main_module: "index.js",
    compatibility_date: o.compatibilityDate ?? "2026-10-01",
    compatibility_flags: [],
    bindings,
    exports: {},
    observability: { enabled: true },
    keep_bindings: ["secret_text"],
  };
  const { exports: _none, ...meta } = metadata;
  await client.call("PUT", `/workers/scripts/${name}`, workerForm(meta as WorkerMetadata, build.code));
  await client.call("POST", `/workers/scripts/${name}/subdomain`, { enabled: true, previews_enabled: false });
  const sub = await client.request<{ subdomain?: string }>("GET", "/workers/subdomain");
  const url = sub.success && sub.result?.subdomain ? `https://${name}.${sub.result.subdomain}.workers.dev` : null;
  log(`deployed ${name} (${(build.bytes / 1024).toFixed(1)} KiB, ${services.length} project service binding${services.length === 1 ? "" : "s"})${url ? ` → ${url}` : ""}`);
  if (!vars.ACCESS_TEAM_DOMAIN) log("  tip: put Cloudflare Access in front of it (`ember dashboard deploy --access --access-email you@example.com`)");
  else if (!vars.DASHBOARD_ADMINS) log("  Access users are read-only: pass --admin <email> to let someone write (the dashboard token is always admin)");
  if (!analytics && !secrets.has("CF_API_TOKEN")) log("  functions page disabled: set EMBER_ANALYTICS_TOKEN (Account Analytics: Read) and redeploy");
  if (!tail && !secrets.has("CF_TAIL_TOKEN")) log("  live logs need a token with Workers Tail: Read: EMBER_TAIL_TOKEN (or the analytics token with that permission too)");
  const perProject = [...secrets, ...Object.keys(sec)].some((s) => s.startsWith("EMBER_ADMIN_TOKEN__"));
  if (!admin && !secrets.has("EMBER_ADMIN_TOKEN") && !perProject) log("  shard status/data disabled: run `ember deploy` in a project with \"dashboard\": true (links it), or set EMBER_ADMIN_TOKEN and redeploy");
  return { name, url, generatedToken, skipped: false, services: services.map((s) => s.worker), bytes: build.bytes };
}
