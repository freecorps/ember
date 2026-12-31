// `ember dev`: codegen + bundle + Miniflare, one recursive watcher on ember/ with a debounce, and one on the project
// root for ember.json (config reloaded, full rebuild) and .dev.vars (vars reloaded, no rebuild). An event only makes the session
// look: it reloads when the files differ from those of the version that runs (dev-changes.ts). The Worker bundle is incremental: one esbuild
// context for the session, disposed on close.

import { mkdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildWorker, createWorkerBuildContext, dueRuntimeProblem, globalRuntimeProblem, projectionRuntimeProblem, projectionsOf, retainRuntimeProblem, type WorkerBuild } from "./build.ts";
import { codegen, type CodegenResult } from "./codegen/index.ts";
import { authTodosLeftWarning } from "./auth-todo.ts";
import { CONFIG_FILE, DirectoryLayoutError, loadProject, SESSION_LOOKUP_SECRET_DEFAULT, type Project } from "./config.ts";
import { TakenUp, type ChangeKind } from "./dev-changes.ts";
import { devDirectory, devDirectoryMismatch, type DevDirectory } from "./dev-directory.ts";
import { DevIndexes } from "./dev-indexes.ts";
import { lockDev, type DevLock } from "./dev-lock.ts";
import { armLocal, dueBindingKeys } from "./due.ts";
import type { AppOrigins, ProjectionManifest, SchemaManifest } from "@freecorps/ember-server";
import { DEV_VARS_FILE, loadDevVars } from "./env.ts";
import { originsOf, refuseOrigins } from "./origins.ts";
import { planRemote, remoteEnv, remoteFingerprint, startRemote, type RemoteSession } from "./remote.ts";
import type { SchemaManifestLike } from "./deploy/ai.ts";
import { miniflareOptions, startLocal, type LocalOptions } from "./local.ts";
import { devDashboardToken, startDevDashboard, type DevDashboard, type DevRegistry } from "./dev-dashboard.ts";

export interface DevOptions {
  port?: number;
  persist?: boolean;
  log?: (line: string) => void;
  /**
   * Opt-in remote bindings (remote.ts): Workers AI, the env's Vectorize indexes, Browser
   * Rendering and Images are the real ones; shards, auth and files stay local. `env` default: "dev".
   */
  remote?: { env?: string };
  /**
   * `ember dev --dashboard`: also serve the Ember Dashboard on this machine (dev-dashboard.ts), in front of this
   * session's runtime, with no login and no account registry. `port` default 8788 (0: any free port).
   */
  dashboard?: { port?: number };
}

const devFile = (project: Project) => join(project.stateDir, "dev.json");

export interface DevSession {
  url: URL;
  close(): Promise<void>;
  /**
   * Settles once the reloads already triggered (by the watchers or `reload`) are done, one still in the watchers' debounce
   * included (tests). A reload restarts the runtime, which cuts the requests on their way: after writing a file, call this
   * before the next request, also after `reload`, since the watcher may have seen the write first and reload for it too.
   */
  idle(): Promise<void>;
  /** What a change of `kind` would do, without waiting for the watcher, and whether or not a file changed (tests). */
  reload(kind: ChangeKind): Promise<void>;
  /** Builds of the session and the esbuild contexts they used (one, until ember.json changes the build options). */
  readonly stats: { builds: number; contexts: number };
  /** `dashboard` option: where the local dashboard answers. */
  readonly dashboard: { url: URL } | null;
  /** The session's admin token, bound in the local runtime (tests, in process; never printed or written). */
  readonly adminToken: string;
}

export async function dev(project: Project, opts: DevOptions = {}): Promise<DevSession> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const taken = new TakenUp();
  taken.take("config", project); // (Its caller has just read it.)
  // The app's type errors are only warnings: they are looked for and told once its new version runs, or once it failed to.
  let find: (() => string[]) | undefined;
  const typeErrors: TypeErrors = {
    of: (gen) => void (find = gen.typeErrors),
    tell: () => {
      const f = find;
      find = undefined;
      try {
        for (const w of f?.() ?? []) log(`warning: ${w}`);
      } catch (e) {
        log(`error: ${(e as Error).message}`);
      }
    },
  };
  // Before anything is written: the state may be another session's (#1038). Without persistence there is none to share.
  const lock = (opts.persist ?? true) ? await lockDev(project) : null;
  try {
    return await devSession(project, opts, log, typeErrors, lock, taken);
  } catch (e) {
    lock?.release();
    typeErrors.tell();
    throw e;
  }
}

type TypeErrors = { of(gen: CodegenResult): void; tell(): void };

async function devSession(project: Project, opts: DevOptions, log: (line: string) => void, typeErrors: TypeErrors, lock: DevLock | null, taken: TakenUp): Promise<DevSession> {
  // One TypeScript program for the whole session: each save re-checks incrementally.
  const oracle = new (await import("./codegen/returnTypes.ts")).TypeOracle();
  const outDir = join(project.stateDir, "build", "dev");
  // One incremental esbuild context for the session's Worker bundles (disposed in close()).
  const buildContext = createWorkerBuildContext();

  let schema: SchemaManifestLike = { tables: {} };
  let projections: ProjectionManifest[] = [];
  let declaredEnv: Array<{ name: string; optional: boolean }> = [];
  /** A build of `p` and what the session takes from it once it is running (`adopt`). */
  type Built = { build: WorkerBuild; schema: SchemaManifestLike; projections: ProjectionManifest[]; schemaVersion: string | null; env: typeof declaredEnv; components: LocalOptions["components"]; origins: AppOrigins | undefined };
  const rebuild = async (p: Project): Promise<Built> => {
    const t = Date.now();
    taken.take("code", p);
    const gen = await codegen(p, { oracle, typeErrorsLater: true });
    typeErrors.of(gen);
    for (const w of gen.warnings) log(`warning: ${w}`);
    const build = await buildWorker(p, { outDir, loaded: gen.loaded, context: buildContext });
    // (With one codegen did reach, its warnings already say that nothing deploys.)
    if (build.authTodosLeft && !build.authTodos) log(`warning: ${authTodosLeftWarning(build.authTodosLeft)}`);
    // `.due()` (#247), `{ global: true }` (#248), projections (#249) or `.retain()` (#222) on a runtime without support for it: refused, like the deploy.
    const schema = gen.schema as { tables?: Record<string, unknown> };
    const problem = dueRuntimeProblem(schema, build.dueIndexes) ?? globalRuntimeProblem(schema, build.globalIndexes) ?? projectionRuntimeProblem(projectionsOf(gen.loaded), build.projections) ?? retainRuntimeProblem(schema, build.coldRows);
    if (problem) throw new Error(problem);
    log(`built in ${Date.now() - t} ms (${gen.manifest.functions.length} functions, ${(build.bytes / 1024).toFixed(0)} KiB)`);
    return {
      build,
      schema: gen.schema as unknown as SchemaManifestLike,
      projections: projectionsOf(gen.loaded),
      schemaVersion: gen.schema.version,
      env: gen.manifest.env ?? [],
      components: (gen.manifest.schema as { components?: LocalOptions["components"] }).components,
      origins: originsOf(gen.loaded.app),
    };
  };
  let schemaVersion: string | null = null;
  const adopt = (b: Built) => {
    schema = b.schema;
    projections = b.projections;
    schemaVersion = b.schemaVersion;
    declaredEnv = b.env;
    components = b.components;
    origins = b.origins;
  };

  let components: LocalOptions["components"];
  let origins: AppOrigins | undefined;
  // Local secrets and vars: `.dev.vars` (gitignored), re-read on every rebuild.
  const devVars = (p: Project = project) => {
    taken.take("vars", p);
    const d = loadDevVars(p);
    for (const w of d.warnings) log(`warning: ${w}`);
    return d;
  };
  let first: WorkerBuild;
  try {
    const b = await rebuild(project);
    adopt(b);
    first = b.build;
  } catch (e) {
    await buildContext.dispose();
    throw e;
  }
  const dv = devVars();
  try {
    refuseOrigins(origins, dv.vars, DEV_VARS_FILE);
  } catch (e) {
    await buildContext.dispose();
    throw e;
  }
  if (dv.file) log(`${DEV_VARS_FILE}: ${Object.keys(dv.vars).length} value(s) (${Object.keys(dv.vars).join(", ") || "none"})`);
  const missingEnv = declaredEnv.filter((e) => !e.optional && dv.vars[e.name] === undefined).map((e) => e.name);
  if (missingEnv.length) log(`warning: ${DEV_VARS_FILE} lacks ${missingEnv.join(", ")} (declared in defineApp({ env })): actions reading them throw EnvMissing`);
  if (first.auth?.kind === "local" && first.auth.turnstile && !dv.vars.TURNSTILE_SECRET_KEY) {
    log(`warning: auth.turnstile is on but ${DEV_VARS_FILE} has no TURNSTILE_SECRET_KEY: sign-up/sign-in answer 500 (Turnstile's test secret 1x0000000000000000000000000000000AA always passes)`);
  }
  if (first.auth?.kind === "remote") {
    const lookup = first.auth.sessionLookup;
    log(`auth: remote (${first.auth.from}): users, sessions, revocation and key rotation live there, not in this project`);
    if (!lookup) log(`auth: sensitive functions are refused for its JWTs (no auth.sessionLookup to check their session)`);
    else if (!dv.vars[lookup.secretEnv ?? SESSION_LOOKUP_SECRET_DEFAULT]) log(`warning: auth.sessionLookup is on but ${DEV_VARS_FILE} has no ${lookup.secretEnv ?? SESSION_LOOKUP_SECRET_DEFAULT}: sensitive calls are refused`);
  }
  let remote: RemoteSession | null = null;
  if (opts.remote) {
    const env = remoteEnv(project, opts.remote.env);
    log(`ember dev --remote: binding real resources of "${env}" (billed; writes land in them)`);
    remote = await startRemote(project, env, schema, log);
  }
  // Binding names and the indexes behind them: a renamed index (same binding) needs a new session too.
  const remoteKeys = () => remoteFingerprint(planRemote(project, remote!.plan.env, schema));
  const boundKeys = remote ? remoteFingerprint(remote.plan) : "";
  // `--dashboard`: a session token opens the runtime's admin endpoints to the local dashboard, and a local D1 is the
  // registry (the runtime fills its shard catalog; the dashboard keeps its audit log there).
  const dashToken = opts.dashboard ? devDashboardToken() : null;
  // The shard catalog's layout of the local state (W16, Z2, AA4, D-86), decided before Miniflare creates the state
  // directory. A session token reads the layout back from the runtime after start (the dashboard's, else one of its own).
  let dirLayout: DevDirectory;
  let indexes: DevIndexes;
  try {
    dirLayout = devDirectory(project, { persist: opts.persist ?? true, protocol: first.directoryProtocol ?? null });
    indexes = new DevIndexes(project, { persist: opts.persist ?? true, layout: dirLayout.layout });
    indexes.plan(schema as unknown as SchemaManifest, projections, log);
  } catch (e) {
    await remote?.dispose();
    await buildContext.dispose();
    throw e;
  }
  const sessionToken = dashToken ?? devDashboardToken();
  const directory = dirLayout.layout === "buckets" ? { directory: dirLayout.binding } : {};
  // The session's own values win over `.dev.vars`.
  const sessionVars = (vars: Record<string, string>) => ({ ...vars, ...indexes.vars(), EMBER_DEV_PERF: "1", EMBER_ADMIN_TOKEN_DASHBOARD: sessionToken });
  let local: Awaited<ReturnType<typeof startLocal>>;
  try {
    local = await startLocal(project, first, { ...(opts.port !== undefined ? { port: opts.port } : { port: 8787 }), persist: opts.persist ?? true, vars: sessionVars(dv.vars), ...(remote ? { remote: remote.bindings } : {}), ...(components ? { components } : {}), ...(dashToken ? { registry: true } : {}), ...directory });
    let why = "no answer";
    const status = await local.mf
      .dispatchFetch(new URL("/api/_ember/shards/migration", local.url), { headers: { authorization: `Bearer ${sessionToken}` } })
      .then(async (r) => {
        why = `HTTP ${r.status}`;
        return r.ok ? ((await r.json()) as Parameters<typeof devDirectoryMismatch>[2]) : r.status === 404 ? ("absent" as const) : null;
      })
      .catch((e: unknown) => {
        why = (e as Error).message;
        return null;
      });
    const refused = devDirectoryMismatch(project, dirLayout, status, { url: local.url, why });
    if (refused) {
      await local.mf.dispose();
      throw new DirectoryLayoutError(refused);
    }
  } catch (e) {
    await remote?.dispose();
    await buildContext.dispose();
    throw e;
  }
  const url = local.url;
  let dashboard: DevDashboard | null = null;
  // `current` is the running build and `project` the config it was built from: `.dev.vars` reloads apply both.
  let current = first;
  let currentVars = dv.vars;
  const apply = async (p: Project, build: WorkerBuild, vars: Record<string, string>, comps: LocalOptions["components"]) => {
    try {
      await local.mf.setOptions(miniflareOptions(p, build, { port: Number(url.port), persist: opts.persist ?? true, vars: sessionVars(vars), ...(remote ? { remote: remote.bindings } : {}), ...(comps ? { components: comps } : {}), ...(dashToken ? { registry: true } : {}), ...directory }));
    } catch (e) {
      taken.forget(); // Nothing may be running now. (And a restart for an index fails without failing its reload.)
      throw e;
    }
    current = build;
    currentVars = vars;
    // setOptions() invalidates what getD1Database() returned: the local dashboard gets the new handle.
    if (dashboard) dashboard.setRegistry((await local.mf.getD1Database("EMBER_REGISTRY")) as unknown as DevRegistry);
  };
  // Global indexes and projections: the builds this version needs, as a deploy's last step. A new one restarts the runtime once more, so its
  // build begins before the session says where it answers (#1047), and only the walk over the shards goes on after that.
  const admin = { url: url.origin, adminToken: sessionToken };
  // The same version: a .dev.vars saved meanwhile is not read here, but by the reload that checks it.
  const restart = () => apply(project, current, currentVars, components);
  const settleIndexes = () => indexes.settle(admin, restart, log);
  const begun = await indexes.begin(admin, restart, log);
  lock?.at(url);
  mkdirSync(project.stateDir, { recursive: true });
  writeFileSync(devFile(project), JSON.stringify({ url: url.href, pid: process.pid }) + "\n");
  // Miniflare exits the process on SIGINT itself, so the marker is removed synchronously on exit.
  const removeMarker = () => rmSync(devFile(project), { force: true });
  process.once("exit", removeMarker);
  log(`ember dev: ${url.href}  (state in ${join(project.stateDir, "state")})`);
  if (dirLayout.layout === "buckets") log(`shard catalog: buckets (N = ${dirLayout.n}${dirLayout.born ? ", born" : ""}${dirLayout.created ? ", a new state" : ""})`);
  else if (dirLayout.notice) log(dirLayout.notice);
  if (opts.dashboard && dashToken) {
    try {
      const registry = (await local.mf.getD1Database("EMBER_REGISTRY")) as unknown as DevRegistry;
      dashboard = await startDevDashboard({ project: project.config.project, runtime: url, registry, adminToken: dashToken, ...(opts.dashboard.port !== undefined ? { port: opts.dashboard.port } : {}), schemaVersion, log });
    } catch (e) {
      await local.mf.dispose();
      await remote?.dispose();
      await buildContext.dispose();
      removeMarker();
      throw e;
    }
  }

  /** An ember.json read but not built yet (its rebuild failed): code changes build it until one succeeds. */
  let pending: Project | null = null;
  /** The last build does not run: what `.dev.vars` had made its `defineApp({ origins })` wrong. A new `.dev.vars` tries again. */
  let refused = false;
  /**
   * `code`: an ember/ file changed: codegen + bundle + reload. `config`: ember.json changed: the project is loaded again
   * (a broken file keeps the previous one) and rebuilt, since it shapes the bundle (auth, resources, build options);
   * the session takes the new config only once that build runs, so a failed one leaves the running pair as it was.
   * `vars`: .dev.vars changed: the Worker gets the new values, nothing is rebuilt (but a build that they had kept out).
   */
  const reloadNow = async (kind: ChangeKind) => {
    taken.begin();
    try {
      if (kind === "vars" && !refused) {
        const dv = devVars();
        refuseOrigins(origins, dv.vars, DEV_VARS_FILE);
        await apply(project, current, dv.vars, components);
        await settleIndexes();
        log(`${DEV_VARS_FILE}: reloaded (${Object.keys(dv.vars).length} value(s))`);
        return;
      }
      if (kind === "config") {
        taken.take("config", project);
        const next = loadProject(project.root);
        if (next.config.project !== project.config.project) log(`warning: ${CONFIG_FILE}: the project name changed (${project.config.project} → ${next.config.project}); restart \`ember dev\` to use the new local state`);
        if (JSON.stringify(next.config.resources ?? null) !== JSON.stringify(project.config.resources ?? null) && remote) log(`warning: ${CONFIG_FILE}: resources changed; restart \`ember dev --remote\` to bind them remotely`);
        pending = next;
        watchSources(next.dir); // the functions directory it names (`functionsDir`), even before it builds
      }
      const target = pending ?? project;
      const b = await rebuild(target);
      const { vars } = devVars(target);
      refused = true;
      refuseOrigins(b.origins, vars, DEV_VARS_FILE);
      refused = false;
      indexes.plan(b.schema as unknown as SchemaManifest, b.projections, log);
      await apply(target, b.build, vars, b.components);
      adopt(b);
      project = target;
      pending = null;
      await armDue();
      await settleIndexes();
      // The local dashboard compares each shard's reported schema with the running build's.
      if (dashboard) await dashboard.sync({ schemaVersion }).catch((e: unknown) => log(`warning: the local dashboard's registry still has the previous schema (${(e as Error).message}): its "behind" states may be wrong until the next reload`));
      if (remote && remoteKeys() !== boundKeys) log("warning: the schema's external indexes changed (added, removed or now a different index): restart `ember dev --remote` to bind (and create) them remotely");
      log(kind === "config" ? `${CONFIG_FILE}: reloaded` : "reloaded");
    } catch (e) {
      taken.failed();
      log(`error: ${(e as Error).message}`);
    } finally {
      typeErrors.tell();
    }
  };
  // Due indexes: the shards of the local state arm for the bindings a build adds, as a deploy's walk does. The session's
  // first build counts as adding them all: the schema may have changed while it was stopped.
  let dueArmed: string[] = [];
  const armDue = async () => {
    const keys = dueBindingKeys(schema);
    const added = keys.some((k) => !dueArmed.includes(k));
    dueArmed = keys;
    if (added) await armLocal({ url: url.origin, adminToken: sessionToken }, keys, log);
  };
  let running: Promise<void> = armDue().then(() => (begun ? indexes.finish(admin, log) : undefined)).finally(typeErrors.tell);
  const reload = (kind: ChangeKind) => (running = running.then(() => reloadNow(kind)));
  const changed = (kind: ChangeKind) => taken.changed(kind, pending ?? project);

  // Debounced per kind (a save often fires several events); a code change wins over a vars one in the same burst. Whether there is
  // a change is asked when its turn comes: a reload before it may have read the files already.
  const timers = new Map<ChangeKind, NodeJS.Timeout>();
  const schedule = (kind: ChangeKind) => {
    clearTimeout(timers.get(kind));
    timers.set(kind, setTimeout(() => {
      timers.delete(kind);
      running = running.then(() => (changed(kind) ? reloadNow(kind) : undefined));
    }, 150));
  };
  // ember/ (the config's `functionsDir`), recursive; changes in _generated are ours and ignored. Replaced when a
  // reloaded ember.json names another directory.
  let watcher: ReturnType<typeof watch> | null = null;
  let watched = "";
  // Set once close() starts: a config reload still queued then must not open a watcher close() never closes.
  let closing = false;
  function watchSources(dir: string) {
    if (closing || dir === watched) return;
    const w = watch(dir, { recursive: true }, (_event, file) => {
      const f = String(file ?? "");
      if (f.split(/[\\/]/).some((part) => part === "_generated" || part.startsWith("."))) return;
      if (f.split(/[\\/]/).includes("node_modules")) taken.forget("code"); // (Not among the files that are compared.)
      schedule("code");
    });
    watcher?.close();
    watcher = w;
    watched = dir;
  }
  watchSources(project.dir);
  // The project root, not recursive: only ember.json and .dev.vars (editors save through a rename: match by name).
  const rootWatcher = watch(project.root, (_event, file) => {
    const f = String(file ?? "");
    if (f === CONFIG_FILE) schedule("config");
    else if (f === DEV_VARS_FILE) schedule("vars");
  });
  // A save after the first build had read the file, and before there was a watcher: no event has to come for it.
  for (const kind of ["config", "code", "vars"] as const) if (changed(kind)) schedule(kind);

  return {
    url,
    stats: {
      get builds() {
        return buildContext.stats.rebuilds;
      },
      get contexts() {
        return buildContext.stats.contexts;
      },
    },
    dashboard: dashboard ? { url: dashboard.url } : null,
    adminToken: sessionToken,
    reload,
    idle: async () => {
      for (let seen: Promise<void> | null = null; timers.size > 0 || seen !== running; ) {
        if (timers.size > 0) await new Promise((r) => setTimeout(r, 25));
        else await (seen = running);
      }
    },
    async close() {
      closing = true;
      for (const t of timers.values()) clearTimeout(t);
      watcher?.close();
      rootWatcher.close();
      await running;
      await dashboard?.close();
      await local.mf.dispose();
      await remote?.dispose();
      await buildContext.dispose();
      process.off("exit", removeMarker);
      removeMarker();
      lock?.release();
    },
  };
}

export function devUrl(project: Project): string | null {
  try {
    return (JSON.parse(readFileSync(devFile(project), "utf8")) as { url: string }).url;
  } catch {
    return null;
  }
}
