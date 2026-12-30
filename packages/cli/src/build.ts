// esbuild: (1) a Node bundle of the user's schema/functions/crons, imported by codegen to read the manifest, and
// (2) the Worker bundle for workerd: a generated entry that calls createEmberWorker and exports the DO classes.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { constants as vmConstants, runInThisContext } from "node:vm";
import { cronList, type AppDefinition, type EnvSource, type ProjectionManifest, setEnvSource } from "@freecorps/ember-server";
import * as esbuild from "esbuild";
import type { AuthStaticSettings } from "@freecorps/ember-auth";
import { authTodoRecorder, authTodosLeft, explainAuthTodos, type AuthTodo, type AuthTodoRecorder } from "./auth-todo.ts";
import type { RefreshDeployOptions } from "./deploy/claims.ts";
import { authSettings, SESSION_LOOKUP_SECRET_DEFAULT, type Project } from "./config.ts";
import { locateEvalError } from "./eval-error.ts";
import { discover, ident, type ProjectFiles } from "./modules.ts";
import { CLI_ROOT, SOURCE_CONDITIONS } from "./source.ts";
import { WORKER_BUILD_OPTIONS } from "./worker-bundle.ts";

/** Fallback resolution: the CLI's own dependencies (@freecorps/ember-runtime, @freecorps/ember-server) when the project lacks them. */
const NODE_PATHS = [join(CLI_ROOT, "node_modules"), resolve(CLI_ROOT, "..", "..")];

/**
 * Version of the `@freecorps/ember-runtime` the Worker bundle gets: the first `node_modules` copy from the project up
 * (as esbuild resolves it), then from the CLI up (its own dependency). Deployed as the EMBER_RUNTIME_VERSION var.
 * Null when none is found.
 */
export function runtimeVersion(projectDir: string, cliRoot: string = CLI_ROOT): string | null {
  const j = packageJsonOf("@freecorps/ember-runtime", projectDir, cliRoot);
  return typeof j?.version === "string" ? j.version : null;
}

/**
 * The directory protocol of the `@freecorps/ember-runtime` the bundle gets (catalog §9.1, the build marker): its
 * package.json `"ember": { "directoryProtocol": n }`, which the first runtime with bucket support sets (slice 6b).
 * Null: no bucket support (an older runtime, or none found).
 */
export function runtimeDirectoryProtocol(projectDir: string, cliRoot: string = CLI_ROOT): number | null {
  const p = packageJsonOf("@freecorps/ember-runtime", projectDir, cliRoot)?.ember?.directoryProtocol;
  return Number.isSafeInteger(p) && (p as number) > 0 ? (p as number) : null;
}

/**
 * The replicated tables' layout version of the `@freecorps/ember-runtime` the bundle gets (#220 slice 3, the layout
 * floor of docs/design/replicated-snapshots.md §11.2): its package.json `"ember": { "replicasLayout": n }`, set from
 * the first runtime with the pull layout on. Null: no pull support (an older runtime, or none found).
 */
export function runtimeReplicasLayout(projectDir: string, cliRoot: string = CLI_ROOT): number | null {
  const p = packageJsonOf("@freecorps/ember-runtime", projectDir, cliRoot)?.ember?.replicasLayout;
  return Number.isSafeInteger(p) && (p as number) > 0 ? (p as number) : null;
}

/** Whether the bundled `@freecorps/ember-runtime` runs N Auth shards (#217 c6d): its package.json `"ember": { "authShards": 1 }`. */
export function runtimeAuthShards(projectDir: string, cliRoot: string = CLI_ROOT): boolean {
  return packageJsonOf("@freecorps/ember-runtime", projectDir, cliRoot)?.ember?.authShards === 1;
}

/** Whether the bundled `@freecorps/ember-runtime` delivers session events (#235; its package.json `"ember": { "sessionEvents": 1 }`): else the Auth DO would journal every session for nobody. */
export function runtimeSessionEvents(projectDir: string, cliRoot: string = CLI_ROOT): boolean {
  return packageJsonOf("@freecorps/ember-runtime", projectDir, cliRoot)?.ember?.sessionEvents === 1;
}

/**
 * The due-index support of the `@freecorps/ember-runtime` the bundle gets (#247, docs/design/due-indexes.md §6.1): its
 * package.json `"ember": { "dueIndexes": n }`, which the first runtime that delivers due rows sets (slice 2). Null: none
 * (an older runtime, or none found): a schema with `.due()` would deploy and never be delivered.
 */
export function runtimeDueIndexes(projectDir: string, cliRoot: string = CLI_ROOT): number | null {
  const p = packageJsonOf("@freecorps/ember-runtime", projectDir, cliRoot)?.ember?.dueIndexes;
  return Number.isSafeInteger(p) && (p as number) > 0 ? (p as number) : null;
}

/**
 * Why a schema cannot run on a runtime (null: it can): `.due()` bindings need a runtime with due-index support
 * (`runtimeDueIndexes`), or their rows would never be delivered. `ember deploy` and `ember dev` refuse with it; codegen
 * warns.
 */
export function dueRuntimeProblem(schema: { tables?: Record<string, unknown> } | undefined, dueIndexes: number | null | undefined): string | null {
  if ((dueIndexes ?? 0) >= 1) return null;
  const bound = Object.entries(schema?.tables ?? {}).flatMap(([t, m]) => ((m as { due?: Array<{ index: string }> }).due ?? []).map((d) => `${t}.${d.index}`));
  if (!bound.length) return null;
  return `schema.ts declares due indexes (.due() on ${bound.join(", ")}), but the bundled @freecorps/ember-runtime does not deliver them (its package.json has no "ember": { "dueIndexes" }): their rows would never be delivered. Upgrade @freecorps/ember-runtime to a version with due indexes, or remove the .due() calls.`;
}

/**
 * The same for global indexes (#248, docs/design/routing.md §3): `"ember": { "globalIndexes": n }`, which the first runtime
 * that sends rows' keys to the index buckets sets. Null: none.
 */
export function runtimeGlobalIndexes(projectDir: string, cliRoot: string = CLI_ROOT): number | null {
  const p = packageJsonOf("@freecorps/ember-runtime", projectDir, cliRoot)?.ember?.globalIndexes;
  return Number.isSafeInteger(p) && (p as number) > 0 ? (p as number) : null;
}

/** `dueRuntimeProblem`, for `{ global: true }`: on a runtime without them every lookup would fail. */
export function globalRuntimeProblem(schema: { tables?: Record<string, unknown> } | undefined, globalIndexes: number | null | undefined): string | null {
  if ((globalIndexes ?? 0) >= 1) return null;
  const names = Object.entries(schema?.tables ?? {}).flatMap(([t, m]) => ((m as { global?: Array<{ index: string }> }).global ?? []).map((g) => `${t}.${g.index}`));
  if (!names.length) return null;
  return `schema.ts declares global indexes ({ global: true } on ${names.join(", ")}), but the bundled @freecorps/ember-runtime does not keep them (its package.json has no "ember": { "globalIndexes" }): the directory would never learn of a row, and no lookup would work. Upgrade @freecorps/ember-runtime to a version with global indexes, or remove the option.`;
}

/** The same for projections (#249, docs/design/projections.md): `"ember": { "projections": n }`. Null: none. */
export function runtimeProjections(projectDir: string, cliRoot: string = CLI_ROOT): number | null {
  const p = packageJsonOf("@freecorps/ember-runtime", projectDir, cliRoot)?.ember?.projections;
  return Number.isSafeInteger(p) && (p as number) > 0 ? (p as number) : null;
}

/** `dueRuntimeProblem`, for `defineApp({ projections })`: a runtime without them would keep no row. */
export function projectionRuntimeProblem(projections: ReadonlyArray<{ name: string }>, support: number | null | undefined): string | null {
  if ((support ?? 0) >= 1 || !projections.length) return null;
  return `ember.config.ts names projections (${projections.map((p) => p.name).join(", ")}), but the bundled @freecorps/ember-runtime does not keep them (its package.json has no "ember": { "projections" }): no row would ever be sent. Upgrade @freecorps/ember-runtime to a version with projections, or remove them from defineApp.`;
}

/** The same for `.retain()` (#222, docs/design/cold-tier.md): `"ember": { "coldRows": n }`, which the first runtime that moves old rows to R2 and reads them there sets. Null: none. */
export function runtimeColdRows(projectDir: string, cliRoot: string = CLI_ROOT): number | null {
  const p = packageJsonOf("@freecorps/ember-runtime", projectDir, cliRoot)?.ember?.coldRows;
  return Number.isSafeInteger(p) && (p as number) > 0 ? (p as number) : null;
}

/** `dueRuntimeProblem`, for `.retain()`: a runtime without an archive would keep every row, and one whose archive has rows would not read them. */
export function retainRuntimeProblem(schema: { tables?: Record<string, unknown> } | undefined, coldRows: number | null | undefined): string | null {
  if ((coldRows ?? 0) >= 1) return null;
  const names = Object.entries(schema?.tables ?? {}).flatMap(([t, m]) => ((m as { retain?: unknown }).retain ? [t] : []));
  if (!names.length) return null;
  return `schema.ts declares .retain() on ${names.join(", ")}, but the bundled @freecorps/ember-runtime has no archive for old rows (its package.json has no "ember": { "coldRows" }): none would leave its shard, and one that left could not be read. Upgrade @freecorps/ember-runtime to a version with .retain(), or remove the call.`;
}

/** Whether the bundled `@freecorps/ember-runtime` reads `EMBER_ADMIN_HOST` (#1044; its package.json `"ember": { "adminHost": 1 }`): on an older one the workers.dev address would go on answering everything. */
export function runtimeAdminHost(projectDir: string, cliRoot: string = CLI_ROOT): boolean {
  return packageJsonOf("@freecorps/ember-runtime", projectDir, cliRoot)?.ember?.adminHost === 1;
}

/** The projections of the evaluated app. `composeApp` checked them. */
export const projectionsOf = (loaded: Pick<LoadedProject, "app"> | undefined): ProjectionManifest[] => ((loaded?.app as AppDefinition | undefined)?.projections ?? []).map((p) => p.manifest);

/**
 * Whether the bundled `@freecorps/ember-runtime` copies subscriptions (#235; its package.json
 * `"ember": { "subscriptionReplica": 1 }`): an older one's resync of an organization leaves them out, which deletes them
 * from its shard.
 */
export function runtimeSubscriptionReplica(projectDir: string, cliRoot: string = CLI_ROOT): boolean {
  return packageJsonOf("@freecorps/ember-runtime", projectDir, cliRoot)?.ember?.subscriptionReplica === 1;
}

type PackageJson = { name?: string; version?: string; exports?: Record<string, unknown>; ember?: { directoryProtocol?: unknown; replicasLayout?: unknown; authShards?: unknown; dueIndexes?: unknown; sessionEvents?: unknown; subscriptionReplica?: unknown; globalIndexes?: unknown; projections?: unknown; coldRows?: unknown; adminHost?: unknown } };

/** package.json of `name` as esbuild resolves it: the first `node_modules` copy from the project up, then from the CLI up. */
function packageJsonOf(name: string, projectDir: string, cliRoot: string = CLI_ROOT): PackageJson | null {
  for (const start of [projectDir, cliRoot]) {
    for (let d = resolve(start); ; d = dirname(d)) {
      const pkg = join(d, "node_modules", ...name.split("/"), "package.json");
      if (existsSync(pkg)) {
        try {
          const j = JSON.parse(readFileSync(pkg, "utf8")) as PackageJson;
          if (j.name === name) return j;
        } catch {
          // unreadable: keep looking
        }
      }
      if (dirname(d) === d) break;
    }
  }
  return null;
}

/**
 * Whether the project's `@freecorps/ember-auth` has the lazy entry (`/lazy`, 0.8+). An older copy next to a newer
 * CLI gets the eager entry it understands. Unknown (not found): assume the CLI's own, which has it.
 */
export function authHasLazy(projectDir: string, cliRoot: string = CLI_ROOT): boolean {
  const j = packageJsonOf("@freecorps/ember-auth", projectDir, cliRoot);
  return !j?.exports || "./lazy" in j.exports;
}

/**
 * Whether the project's `@freecorps/ember-auth` has the light SSO entry (`/remote`: `remoteAuth` without Better Auth).
 * An older copy gets `remoteAuth` from `/worker`. Unknown (not found): assume the CLI's own, which has it.
 */
export function authHasRemote(projectDir: string, cliRoot: string = CLI_ROOT): boolean {
  const j = packageJsonOf("@freecorps/ember-auth", projectDir, cliRoot);
  return !j?.exports || "./remote" in j.exports;
}

/**
 * Whether the project's `@freecorps/ember-runtime` has `/worker-entry` (only what the generated entry imports), which
 * keeps the runtime's lazy modules (admin API, `ctx.browser`, …) out of the chunks loaded at startup. An older copy is
 * imported from its root. Unknown (not found): assume the CLI's own, which has it.
 */
export function runtimeHasWorkerEntry(projectDir: string, cliRoot: string = CLI_ROOT): boolean {
  const j = packageJsonOf("@freecorps/ember-runtime", projectDir, cliRoot);
  return !j?.exports || "./worker-entry" in j.exports;
}

/**
 * Whether the project's `@freecorps/ember-runtime` registers lazy actions (`lazyActions` in `/worker-entry`, and an
 * `ActionRunner` that loads them): read from the entry's own file. An older copy gets every module imported statically,
 * and so does a runtime not found from the project nor from the CLI (unknown: the static entry builds with any runtime).
 */
export function runtimeHasLazyActions(projectDir: string, cliRoot: string = CLI_ROOT): boolean {
  for (const start of [projectDir, cliRoot]) {
    for (let d = resolve(start); ; d = dirname(d)) {
      const dir = join(d, "node_modules", "@freecorps", "ember-runtime");
      if (existsSync(join(dir, "package.json"))) {
        for (const f of ["src/worker-entry.ts", "dist/worker-entry.js"]) {
          try {
            if (/\blazyActions\b/.test(readFileSync(join(dir, f), "utf8"))) return true;
          } catch {
            // not this layout
          }
        }
        return false;
      }
      if (dirname(d) === d) break;
    }
  }
  return false;
}

/**
 * The fields of an action the build records (`LazyActionMeta`), plus the handler and the error factories (which come
 * with the module). An action with any other field stays static: whatever the engine reads from it must not be lost
 * in the stand-in.
 */
const LAZY_ACTION_FIELDS = new Set(["type", "visibility", "args", "returns", "shard", "dispatch", "leaseMs", "atMostOnce", "sensitive", "declaresErrors", "errors", "handler"]);

/** What `lazyActions` gets for one action of a lazy module (plain JSON; see `LazyActionMeta` in the server). */
export type LazyActionMeta = Record<string, unknown>;

/**
 * Modules that export only actions (`action`/`internalAction`, at least one), as the project evaluated in Node shows
 * them: they go in the Worker as `import()` (`lazyActions`), so a split build keeps them and what they import out of
 * the chunks every isolate (each Shard DO) evaluates at startup. Queries and mutations stay static: the engine runs
 * them synchronously. A module is left static when it holds functions in nested objects (the registry would name them
 * differently), when an action has a field the build does not record (`LAZY_ACTION_FIELDS`), or when what the engine
 * reads before loading it (args, returns, shard...) does not survive JSON. In doubt, static. At run time, `lazyActions`
 * refuses a loaded definition that differs from this metadata.
 */
export function lazyActionModules(modules: LoadedProject["modules"]): Map<string, Record<string, LazyActionMeta>> {
  const out = new Map<string, Record<string, LazyActionMeta>>();
  const isFn = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && (x as Record<symbol, unknown>)[Symbol.for("ember.function")] === true;
  // As deep as the registry looks (`flattenFunctions`); a cycle exhausts the stack and keeps the module static.
  const nestsFunctions = (x: unknown): boolean => {
    if (typeof x !== "object" || x === null) return false;
    if (isFn(x)) return true;
    try {
      return Object.values(x).some((y) => nestsFunctions(y));
    } catch {
      return true;
    }
  };
  next: for (const [path, mod] of Object.entries(modules)) {
    const meta: Record<string, LazyActionMeta> = {};
    for (const [name, x] of Object.entries(mod ?? {})) {
      if (isFn(x)) {
        if (x.type !== "action") continue next;
        if (Object.keys(x).some((k) => !LAZY_ACTION_FIELDS.has(k))) continue next;
        const m: LazyActionMeta = { type: "action", visibility: x.visibility, args: x.args };
        for (const k of ["returns", "shard", "dispatch", "leaseMs", "atMostOnce", "sensitive", "declaresErrors"] as const) if (x[k] !== undefined) m[k] = x[k];
        const errors = Array.isArray(x.errors) ? (x.errors as Array<{ code?: unknown }>).map((e) => String(e?.code ?? "")).filter(Boolean) : [];
        if (errors.length) m.errorCodes = errors;
        let same = false;
        try {
          same = isDeepStrictEqual(JSON.parse(JSON.stringify(m)), m);
        } catch {
          same = false;
        }
        if (!same) continue next;
        meta[name] = m;
      } else if (typeof x === "object" && x !== null && !name.includes(":") && nestsFunctions(x)) continue next;
    }
    if (Object.keys(meta).length) out.set(path, meta);
  }
  return out;
}

/** Durable Object classes exported by every Ember Worker (PLAN D4). */
export const DO_CLASSES = [
  { className: "Shard", binding: "SHARD" },
  { className: "System", binding: "SYSTEM" },
] as const;
/** The project's own `Auth` DO (Better Auth next to its SQLite), when `ember/auth.config.ts` exists. */
export const AUTH_DO = { className: "Auth", binding: "AUTH" } as const;

export type DoClass = { className: string; binding: string };
export const doClasses = (auth: boolean): DoClass[] => (auth ? [...DO_CLASSES, AUTH_DO] : [...DO_CLASSES]);

/**
 * How the Worker authenticates: its own `Auth` DO (`ember/auth.config.ts`), another project's JWTs (ember.json
 * `auth.from`, SSO), or no auth hook at all.
 */
export type AuthMode =
  | {
      kind: "local";
      project: string;
      syncShard: string;
      turnstile?: true | import("./config.ts").TurnstileConfig;
      /**
       * Profile sync (PLAN §9): the app has `users:sync`, so the entry wires `onUserChange` (and the Auth DO its user
       * journal triggers). False: no hook, no triggers (+2 rows written per user write for nothing). Default true.
       */
      profileSync?: boolean;
      /** ember/auth.config.ts subscribes to session events (`ember.replicate.events.session`, #235). */
      sessionEvents?: boolean;
    }
  | { kind: "remote"; from: string; sessionLookup?: import("./config.ts").SessionLookupConfig; sessionsWithoutClaims?: true; refusedChecksPerMinute?: number | false; issuer?: string }
  | null;

export function authModeOf(project: Project, files: Pick<ProjectFiles, "authConfig">, env?: string): AuthMode {
  const s = authSettings(project, env);
  if (s.from) {
    if (files.authConfig) throw new Error(`ember.json auth.from (SSO) and ember/auth.config.ts are mutually exclusive: remove one`);
    if (s.turnstile) throw new Error(`ember.json auth.turnstile protects this project's own sign-up/sign-in: with auth.from (SSO) set it on the identity project`);
    // A project name is resolved to its URL by `ember deploy` (registry, sso.ts); other commands need the URL.
    if (!/^https?:\/\//.test(s.from)) throw new Error(`auth.from "${s.from}" is a project name: \`ember deploy\` resolves it through the account registry; for ${env ?? "this command"} set environments.${env ?? "<env>"}.auth.from to the identity project's URL`);
    return { kind: "remote", from: s.from, ...(s.sessionLookup ? { sessionLookup: s.sessionLookup } : {}), ...(s.sessionsWithoutClaims ? { sessionsWithoutClaims: true as const } : {}), ...(s.refusedChecksPerMinute !== undefined ? { refusedChecksPerMinute: s.refusedChecksPerMinute } : {}), ...(s.issuer !== undefined ? { issuer: s.issuer } : {}) };
  }
  if (s.issuer !== undefined) throw new Error(`ember.json auth.issuer is the issuer of auth.from's JWTs: set auth.from too (this project's own is auth.url)`);
  if (s.refusedChecksPerMinute !== undefined) throw new Error(`ember.json auth.refusedChecksPerMinute is about the session tokens that auth.from refuses: set auth.from too`);
  if (s.sessionsWithoutClaims) throw new Error(`ember.json auth.sessionsWithoutClaims is about the session tokens of auth.from: set auth.from too`);
  if (s.sessionLookup) {
    throw new Error(`ember.json auth.sessionLookup checks sessions of auth.from's JWTs: set auth.from too (a project with its own auth checks sessions in its Auth DO)`);
  }
  if (s.turnstile && !files.authConfig) throw new Error(`ember.json auth.turnstile needs ember/auth.config.ts (the project's own auth)`);
  if (files.authConfig) return { kind: "local", project: project.config.project, syncShard: s.syncShard ?? "global:main", ...(s.turnstile ? { turnstile: s.turnstile } : {}) };
  return null;
}

const spec = (file: string) => JSON.stringify(file.split("\\").join("/"));

/** The runtime entry the generated Worker imports (`/worker-entry`), or the package root for an older runtime. */
export const RUNTIME_WORKER_ENTRY = "@freecorps/ember-runtime/worker-entry";

/** Worker entry module source. Static imports only: a Worker cannot list files at runtime. */
/**
 * `authStatic`: what the Worker needs from ember/auth.config.ts without loading Better Auth (`authStaticSettings`,
 * computed by `buildWorker`); null for the function form of `defineAuth` (the Worker then loads the config to verify);
 * "eager" for an `@freecorps/ember-auth` that predates `emberAuthLazy`. With SSO (`auth.kind === "remote"`), "eager" is
 * an `@freecorps/ember-auth` that predates `/remote` (`remoteAuth` from `/worker`, Better Auth in the bundle).
 */
/**
 * `replicate`: organization replication (`ember.replicate` in auth.config.ts, PLAN §22 L3), as `authReplicaSpec`
 * computed it at build; null when off.
 */
/** `runtime`: the module the entry imports the runtime from (`runtimeHasWorkerEntry`). */
/** `lazy`: modules of actions only (`lazyActionModules`), imported on first use instead of statically. */
export function workerEntrySource(
  files: ProjectFiles,
  auth: AuthMode = null,
  authStatic: AuthStaticSettings | null | "eager" = null,
  replicate: unknown = null,
  runtime = RUNTIME_WORKER_ENTRY,
  lazy: ReadonlyMap<string, Record<string, LazyActionMeta>> = new Map(),
): string {
  const outboxOpts = (a: Extract<AuthMode, { kind: "local" }>) => `{ shard: ${JSON.stringify(a.syncShard)}${replicate ? `, replicate: ${JSON.stringify(replicate)}` : ""} }`;
  // Only with `users:sync` (the outbox's function): without it every user write would journal rows nobody reads.
  const origin = (a: Extract<AuthMode, { kind: "remote" }>) => (a.issuer === undefined ? "" : `, issuer: ${JSON.stringify(a.issuer)}`) + (a.sessionsWithoutClaims ? ", sessionsWithoutClaims: true" : "") + (a.refusedChecksPerMinute === undefined ? "" : `, refusedChecksPerMinute: ${a.refusedChecksPerMinute}`);
  const sync = (a: Extract<AuthMode, { kind: "local" }>) => (a.profileSync === false ? "" : ", onUserChange: outbox.onUserChange");
  // `defineApp({ origins })`: Better Auth trusts them too.
  const origins = files.appConfig ? ", origins: app.origins" : "";
  if (!files.schema) throw new Error("ember/schema.ts is missing (it must `export default defineSchema(...)`)");
  const lazyMods = files.modules.filter((m) => lazy.has(m.path));
  if (auth?.kind === "local" && !files.authConfig) throw new Error("internal: local auth without ember/auth.config.ts");
  const authLines: string[] =
    auth?.kind === "local" && authStatic === "eager"
      ? [
          // An @freecorps/ember-auth without the lazy entry (authHasLazy): Better Auth in every isolate, as before.
          `import { emberAuth } from "@freecorps/ember-auth/worker";`,
          `import authConfig from ${spec(files.authConfig!)};`,
          `const outbox = authOutbox({ shard: ${JSON.stringify(auth.syncShard)} });`,
          `const auth = emberAuth(authConfig, { project: ${JSON.stringify(auth.project)}${origins}${sync(auth)}${auth.turnstile ? `, turnstile: ${JSON.stringify(auth.turnstile)}` : ""} });`,
          "export const Auth = outbox.wrap(auth.Auth);",
        ]
      : auth?.kind === "local"
      ? [
          "// Better Auth and auth.config.ts are evaluated on first use (the Auth DO, /api/auth/*): the Shard isolates never",
          "// load them, and tokens are verified from the static settings below (docs/spikes/remote/latency-protocol.md §3).",
          `import { emberAuthLazy } from "@freecorps/ember-auth/lazy";`,
          auth.profileSync === false
            ? "// No internal.users.sync: no profile sync hook, so the Auth DO installs no user journal triggers."
            : "// Profile sync (PLAN §9): user changes go to an outbox in the Auth DO, delivered to internal.users.sync.",
          ...(replicate ? ["// Organization replication (PLAN §22 L3): Better Auth's org tables, read-only in each org shard (`auth:*`)."] : []),
          `const outbox = authOutbox(${outboxOpts(auth)});`,
          ...(auth.turnstile ? ["// Turnstile (ember.json auth.turnstile): checked in the Worker; secret TURNSTILE_SECRET_KEY."] : []),
          `const auth = emberAuthLazy(() => import(${spec(files.authConfig!)}), { project: ${JSON.stringify(auth.project)}${origins}${sync(auth)}${auth.turnstile ? `, turnstile: ${JSON.stringify(auth.turnstile)}` : ""}, static: ${JSON.stringify(authStatic)}${auth.sessionEvents ? ", sessionEvents: true" : ""} });`,
          "export const Auth = outbox.wrap(auth.Auth);",
        ]
      : auth?.kind === "remote"
        ? [
            "// SSO (PLAN §21): JWTs of the identity project, verified against its JWKS; no Auth DO here.",
            ...(authStatic === "eager"
              ? [`import { remoteAuth } from "@freecorps/ember-auth/worker";`]
              : ["// `/remote`: remoteAuth without Better Auth (jose + the session lookup), so the bundle and cold start stay small.", `import { remoteAuth } from "@freecorps/ember-auth/remote";`]),
            ...(auth.sessionLookup
              ? [
                  `// sensitive functions: the session (sid) is checked at ${auth.sessionLookup.url} (ember.json auth.sessionLookup, PLAN §22 L14);`,
                  `// secret ${auth.sessionLookup.secretEnv ?? SESSION_LOOKUP_SECRET_DEFAULT} (\`ember env set\`).`,
                  `const auth = remoteAuth({ from: ${JSON.stringify(auth.from)}, sessionLookup: ${JSON.stringify(auth.sessionLookup)}${origin(auth)} });`,
                ]
              : [`const auth = remoteAuth({ from: ${JSON.stringify(auth.from)}${origin(auth)} });`]),
          ]
        : ["const auth = undefined;"];
  const lines = [
    "// Generated by `ember` (worker entry). Do not edit.",
    `import { createEmberWorker${auth?.kind === "local" ? ", authOutbox" : ""}${lazyMods.length ? ", lazyActions" : ""} } from ${JSON.stringify(runtime)};`,
    `export { ${DO_CLASSES.map((c) => c.className).join(", ")} } from ${JSON.stringify(runtime)};`,
    `import schema from ${spec(files.schema)};`,
    ...files.modules.flatMap((m, i) => (lazy.has(m.path) ? [] : [`import * as ${ident(m.path, i)} from ${spec(m.file)};`])),
    ...(lazyMods.length
      ? [
          "// Modules of actions only: imported on first use (a chunk of their own), so the isolates that only run queries",
          "// and mutations (every Shard DO) never evaluate them nor the SDKs they import. What the engine reads before that",
          "// (args, shard, dispatch...) was recorded at build.",
          ...files.modules.flatMap((m, i) => (lazy.has(m.path) ? [`const ${ident(m.path, i)} = lazyActions(() => import(${spec(m.file)}), ${JSON.stringify(lazy.get(m.path))});`] : [])),
        ]
      : []),
    files.crons ? `import crons from ${spec(files.crons)};` : "const crons = undefined;",
    files.appConfig ? `import app from ${spec(files.appConfig)};` : "const app = undefined;",
    files.http ? `import http from ${spec(files.http)};` : "const http = undefined;",
    files.triggers ? `import triggers from ${spec(files.triggers)};` : "const triggers = undefined;",
    "const functions = {",
    ...files.modules.map((m, i) => `  ${JSON.stringify(m.path)}: ${ident(m.path, i)},`),
    "};",
    ...authLines,
    "// crons: cronJobs() or CronDef[]; the runtime resolves function references and kinds.",
    "// app: ember.config.ts (components, PLAN §12), composed with schema/functions by the runtime; http: ember/http.ts;",
    "// triggers: ember/triggers.ts (defineTriggers), run by every shard's engine.",
    `export default createEmberWorker({ schema, functions, crons, auth, app, http, triggers${replicate && auth?.kind === "local" && authStatic !== "eager" ? ", replicas: outbox.replicas" : ""} });`,
    "",
  ];
  return lines.join("\n");
}

function evalEntrySource(files: ProjectFiles): string {
  return [
    files.schema ? `import * as schemaMod from ${spec(files.schema)};` : "const schemaMod = {};",
    files.crons ? `import * as cronsMod from ${spec(files.crons)};` : "const cronsMod = {};",
    files.authConfig ? `import * as authMod from ${spec(files.authConfig)};` : "const authMod = {};",
    files.appConfig ? `import * as appMod from ${spec(files.appConfig)};` : "const appMod = {};",
    files.http ? `import * as httpMod from ${spec(files.http)};` : "const httpMod = {};",
    files.triggers ? `import * as triggersMod from ${spec(files.triggers)};` : "const triggersMod = {};",
    files.importConfig ? `import * as importMod from ${spec(files.importConfig)};` : "const importMod = {};",
    ...files.modules.map((m, i) => `import * as ${ident(m.path, i)} from ${spec(m.file)};`),
    "export const schema = schemaMod.default;",
    "export const crons = cronsMod.default;",
    "export const authConfig = authMod.default;",
    "export const app = appMod.default;",
    "export const http = httpMod.default;",
    "export const triggers = triggersMod.default;",
    "export const importConfig = importMod.default;",
    `export const modules = { ${files.modules.map((m, i) => `${JSON.stringify(m.path)}: ${ident(m.path, i)}`).join(", ")} };`,
    "",
  ].join("\n");
}

export interface LoadedProject {
  files: ProjectFiles;
  schema: unknown;
  crons: unknown[];
  /** Default export of `ember/auth.config.ts` (undefined without one). */
  authConfig: unknown;
  /** Default export of `ember/ember.config.ts` (`defineApp()...`), undefined without one. */
  app: unknown;
  /** Default export of `ember/http.ts` (`httpRouter()`), undefined without one. */
  http: unknown;
  /** Default export of `ember/triggers.ts` (`defineTriggers()`), undefined without one. */
  triggers: unknown;
  /** Default export of `ember/import.config.ts` (`defineImport()`), undefined without one. */
  importConfig: unknown;
  modules: Record<string, Record<string, unknown>>;
  /** The files the evaluation bundled (absolute; generated files served from memory excluded). */
  inputs?: string[];
  /** The options `todo()` marks as missing in ember/auth.config.ts; the function form adds its own when it is called. */
  authTodos?: AuthTodo[];
  /** The names given to `defineTxnState` as the app was evaluated, one for each call. */
  txnStates?: string[];
  /** A hash of the code that was evaluated: another one after any change of it. */
  codeHash?: string;
}

type EvalExports = { schema: unknown; crons: unknown[]; authConfig: unknown; app: unknown; http: unknown; triggers: unknown; importConfig: unknown; modules: LoadedProject["modules"] };

/** esbuild's refusal of top-level await in a CommonJS bundle. */
const TOP_LEVEL_AWAIT = /Top-level await is currently not supported with the "cjs" output format/;
/** `import.meta.resolve` read in the CommonJS output (`import.meta` is defined as `__ember_import_meta`): a call, or
 * `resolve` taken off the object (`const { resolve } = import.meta`). An alias (`m = import.meta; m.resolve(x)`) is
 * not seen: it resolves as CommonJS does, which agrees except for `exports` entries with only an "import" condition. */
const USES_META_RESOLVE = /__ember_import_meta\s*(?:\.|\[\s*["'`])\s*resolve\b|\bresolve\b[^;]*?=\s*__ember_import_meta\b/;
let warnedEsmEval = false;

/**
 * Bundles the user's code for Node and evaluates it (validates the schema, yields function metadata). Resolves as Node
 * (no package.json `browser` maps), unlike the Worker bundle (WORKER_BUILD_OPTIONS): contracts.md "Worker bundle".
 *
 * Evaluated as a CommonJS function in this realm (`vm.runInThisContext`), not `import()`ed: Node never unloads an ES
 * module, so `ember dev` importing a new bundle on every save (each with its own copy of the bundled packages) grew the
 * heap with every rebuild. A function's closures are garbage once the `LoadedProject` is dropped. The bundle and its
 * resolution are the same as before (`import.meta` is an object with the bundle path's `url`/`dirname`/`filename` and a
 * `resolve`, whichever way it is read), and a computed `import()` the bundle keeps goes through Node's ES module loader.
 * Code with top-level await cannot be a CommonJS bundle: it is imported as an ES module as before, once warned.
 *
 * `virtual`: generated files served from memory instead of disk (absolute path → content), for `ember codegen --check`.
 */
export async function loadProjectCode(project: Project, files = discover(project.dir), virtual?: Map<string, string>): Promise<LoadedProject> {
  const outDir = join(project.stateDir, "build");
  mkdirSync(outDir, { recursive: true });
  const options = {
    stdin: { contents: evalEntrySource(files), resolveDir: project.dir, sourcefile: "ember-eval.js", loader: "js" as const },
    bundle: true,
    write: false as const,
    platform: "node" as const,
    target: "node22",
    external: ["cloudflare:*"],
    conditions: SOURCE_CONDITIONS,
    nodePaths: NODE_PATHS,
    logLevel: "silent" as const,
    metafile: true as const,
    ...(virtual ? { plugins: [virtualFiles(project.generatedDir, virtual)] } : {}),
  };
  const defines = { cjs: { "import.meta": "__ember_import_meta", __EMBER_AUTH_TODO__: "__ember_auth_todo" }, esm: { __EMBER_AUTH_TODO__: "__ember_auth_todo" } };
  let authTodos: AuthTodo[] = [];
  let txnStates: string[] = [];
  let cjs: string | null = null;
  let inputs: string[] = [];
  try {
    const result = await esbuild.build({
      ...options,
      format: "cjs",
      // The object itself, so `const { url } = import.meta` (or passing it along) sees the bundle's path too.
      define: defines.cjs,
    });
    cjs = result.outputFiles[0]!.text;
    inputs = bundledInputs(result.metafile);
    // `import.meta.resolve` resolves with the ES module conditions (`exports` → "import"), which CommonJS's
    // `require.resolve` cannot reproduce: code that reads it is evaluated as an ES module instead.
    if (USES_META_RESOLVE.test(cjs)) {
      cjs = null;
      if (!warnedEsmEval) {
        warnedEsmEval = true;
        console.warn("ember: the project's code uses import.meta.resolve, so it is evaluated as an ES module, which Node never unloads: `ember dev` memory grows with each rebuild");
      }
    }
  } catch (e) {
    if (!TOP_LEVEL_AWAIT.test(String((e as Error)?.message))) throw e;
    if (!warnedEsmEval) {
      warnedEsmEval = true;
      console.warn("ember: the project's code uses top-level await, so it is evaluated as an ES module, which Node never unloads: `ember dev` memory grows with each rebuild");
    }
  }
  let mod: EvalExports;
  // The module-level `env` (#245) while the code is evaluated here: the shell's environment, and an unset var reads as
  // "" (module scope often builds clients from secrets this machine does not have: `new Client(env.KEY)`).
  const done = beginEvaluation();
  const file = join(outDir, "ember-eval.cjs");
  let evaluated: { format: "cjs" | "esm"; code: string; file: string } = { format: "cjs", code: cjs ?? "", file };
  try {
    if (cjs !== null) {
      const code = cjs;
      const r = definedTxnStates(() => evaluateCjs(code, file, authTodoRecorder(authTodos)));
      txnStates = r.names;
      mod = r.value;
    }
    else {
      const esm = await esbuild.build({ ...options, format: "esm", define: defines.esm });
      inputs = bundledInputs(esm.metafile);
      const code = esm.outputFiles[0]!.text;
      evaluated = { format: "esm", code, file: evalModuleName(code) };
      const r = await importEsm(outDir, code);
      authTodos = r.authTodos;
      mod = r.exports();
    }
  } catch (e) {
    // The source map is built only now (the same bundle again, with one): an evaluation that works does not pay for it.
    const located = await locateEvalError(e, {
      root: project.root,
      dir: project.dir,
      generatedDir: project.generatedDir,
      file: evaluated.file,
      code: evaluated.code,
      bundle: async () => {
        const r = await esbuild.build({
          ...options,
          format: evaluated.format,
          define: defines[evaluated.format],
          outfile: file,
          sourcemap: "external",
          sourcesContent: false,
        });
        const [map, code] = [r.outputFiles.find((f) => f.path.endsWith(".map"))!, r.outputFiles.find((f) => !f.path.endsWith(".map"))!];
        return { outfile: file, code: code.text, map: map.text, meta: r.metafile };
      },
    });
    mod = explainAuthTodos(authTodos, () => {
      throw located;
    });
  } finally {
    done();
  }
  return { files, schema: mod.schema, crons: cronList(mod.crons), authConfig: evaluatedAuth(mod.authConfig, authTodos), authTodos, txnStates, app: mod.app, http: mod.http, triggers: mod.triggers, importConfig: mod.importConfig, modules: mod.modules, inputs, codeHash: createHash("sha256").update(evaluated.code).digest("hex") };
}

/**
 * The names given to `defineTxnState` while `run` evaluates the app, exported slots or not (server txn.ts). (Only of the CommonJS
 * evaluation, which is synchronous: one with top-level await could overlap another's.)
 */
function definedTxnStates<T>(run: () => T): { value: T; names: string[] } {
  const slot = globalThis as unknown as Record<symbol, string[] | undefined>;
  const names: string[] = [];
  slot[DEFINED_TXN_STATES] = names;
  try {
    return { value: run(), names };
  } finally {
    delete slot[DEFINED_TXN_STATES];
  }
}
const DEFINED_TXN_STATES = Symbol.for("ember.txnState.defined");

let evaluating = 0;
let outer: { env: EnvSource; frames: number } | undefined;
/**
 * What the evaluated code runs with: the shell's env, an unset var reading as a placeholder, and stacks deeper than V8's
 * 10 frames (an error thrown inside a library still has the app's line in its stack). Call the answer when done. Counted,
 * since evaluations overlap (one that waits on top-level await): the last one to end puts both back.
 */
function beginEvaluation(): () => void {
  if (evaluating++ === 0) {
    outer = { env: setEnvSource(() => process.env, { placeholders: true }), frames: Error.stackTraceLimit };
    Error.stackTraceLimit = 100;
  }
  return () => {
    if (--evaluating > 0) return;
    setEnvSource(outer!.env.source, { placeholders: outer!.env.placeholders === true });
    Error.stackTraceLimit = outer!.frames;
  };
}

/**
 * ember/auth.config.ts's default export, whose function form (`defineAuth((env) => …)`) the CLI calls after the
 * evaluation, for the tables and the settings. One that fails with an option missing is called again as the module scope
 * ran, with placeholders for the unset vars: nothing of it deploys. A config with none never gets a placeholder here, which
 * could end in a table's name.
 */
function evaluatedAuth(config: unknown, todos: readonly AuthTodo[]): unknown {
  const factory = typeof config === "object" && config !== null ? (config as { factory?: unknown }).factory : undefined;
  if (typeof factory !== "function") return config;
  const called = (env: unknown): unknown => {
    const call = () => (factory as (env: unknown) => unknown)(env);
    try {
      return call();
    } catch (e) {
      if (!todos.length) throw e;
    }
    const done = beginEvaluation();
    try {
      return explainAuthTodos(todos, call);
    } finally {
      done();
    }
  };
  return Object.freeze({ ...(config as object), factory: called });
}

/** The files of a bundle's metafile, absolute: not stdin nor a plugin's namespace (`ember-virtual:...`). */
function bundledInputs(meta: esbuild.Metafile | undefined, workingDir = process.cwd()): string[] {
  if (!meta) return [];
  return Object.keys(meta.inputs)
    .filter((p) => !p.startsWith("<") && !/^[A-Za-z][\w-]+:/.test(p))
    .map((p) => resolve(workingDir, p));
}

/** What `import.meta` reads as in the CommonJS evaluation: the bundle file's, as an ES module there would have. */
interface EvalImportMeta {
  url: string;
  filename: string;
  dirname: string;
  resolve(specifier: string): string;
}

/**
 * Runs a CommonJS bundle as a function of this realm; `file` names it in stack traces and anchors `require`,
 * `import.meta` and dynamic `import()` (Node's default ES module loader, as for a module at `file`).
 */
function evaluateCjs(code: string, file: string, authTodo: AuthTodoRecorder): EvalExports {
  const req = createRequire(file);
  const url = pathToFileURL(file).href;
  const resolveFrom = (specifier: string): string => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) return specifier; // node:, file:, data: …
    if (isBuiltin(specifier)) return `node:${specifier}`; // `fs` resolves to `node:fs`, as in an ES module
    if (specifier.startsWith(".") || specifier.startsWith("/")) return new URL(specifier, url).href;
    try {
      return pathToFileURL(req.resolve(specifier)).href;
    } catch {
      return specifier; // let the loader report it
    }
  };
  const meta: EvalImportMeta = { url, filename: file, dirname: dirname(file), resolve: resolveFrom };
  const fn = runInThisContext(`(function (exports, require, module, __filename, __dirname, __ember_import_meta, __ember_auth_todo) {${code}\n})`, {
    filename: file,
    // `import()` in the script goes through the main context's ES module loader (Node >= 21.7; a callback instead
    // would need --experimental-vm-modules). Node prints an ExperimentalWarning the first time a project uses it.
    importModuleDynamically: vmConstants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  }) as (exports: object, require: NodeJS.Require, module: { exports: object }, filename: string, dirname: string, meta: EvalImportMeta, authTodo: AuthTodoRecorder) => void;
  const module = { exports: {} };
  fn(module.exports, req, module, file, dirname(file), meta, authTodo);
  return module.exports as EvalExports;
}

const evalModuleName = (code: string) => `eval-${createHash("sha256").update(code).digest("hex").slice(0, 12)}.mjs`;

/** The fallback for top-level await: an ES module file, imported (and kept by Node for the life of the process). */
async function importEsm(outDir: string, code: string): Promise<{ authTodos: AuthTodo[]; exports: () => EvalExports }> {
  const out = join(outDir, evalModuleName(code));
  // The recorder of this file, found by name: a module has no arguments. Node evaluates a file once, so the same code
  // again answers what that evaluation recorded.
  const all = esmTodos();
  let mine = all.get(out);
  if (!mine) {
    const todos: AuthTodo[] = [];
    all.set(out, (mine = { todos, record: authTodoRecorder(todos) }));
  }
  // On the bundle's first line, not one of its own: the lines of a stack stay the bundle's (`locateEvalError`).
  writeFileSync(out, `const __ember_auth_todo = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(ESM_TODOS))})].get(${JSON.stringify(out)}).record; ${code}`);
  try {
    const exports = (await import(pathToFileURL(out).href)) as EvalExports;
    return { authTodos: mine.todos, exports: () => exports };
  } catch (e) {
    return {
      authTodos: mine.todos,
      exports: () => {
        throw e;
      },
    };
  } finally {
    rmSync(out, { force: true });
  }
}
const ESM_TODOS = Symbol.for("ember.cli.authTodos");
type EsmTodos = Map<string, { todos: AuthTodo[]; record: AuthTodoRecorder }>;
/** The recorders by file, in a slot of the process the evaluated code cannot replace. */
function esmTodos(): EsmTodos {
  if (!Object.hasOwn(globalThis, ESM_TODOS)) Object.defineProperty(globalThis, ESM_TODOS, { value: new Map() });
  return (globalThis as unknown as Record<symbol, EsmTodos>)[ESM_TODOS]!;
}
esmTodos();

/** A build through the caller's context: reused while the options are the same, else replaced. */
async function incremental(c: WorkerBuildContext, options: esbuild.BuildOptions & { write: false; metafile: true }) {
  const key = JSON.stringify(options);
  if (!c.ctx || c.key !== key) {
    await c.dispose();
    c.ctx = await esbuild.context(options);
    c.key = key;
    c.stats.contexts++;
  }
  c.stats.rebuilds++;
  return c.ctx.rebuild();
}

/** Resolves `<generatedDir>/<name>(.js)` imports to in-memory content. */
function virtualFiles(generatedDir: string, files: Map<string, string>): esbuild.Plugin {
  return {
    name: "ember-virtual-generated",
    setup(b) {
      b.onResolve({ filter: /_generated[\\/][A-Za-z]+(\.js)?$/ }, (a) => {
        const p = resolve(a.resolveDir, a.path.endsWith(".js") ? a.path : `${a.path}.js`);
        return p.startsWith(generatedDir) && files.has(p) ? { path: p, namespace: "ember-virtual" } : undefined;
      });
      b.onLoad({ filter: /.*/, namespace: "ember-virtual" }, (a) => ({ contents: files.get(a.path)!, loader: "js", resolveDir: generatedDir }));
    },
  };
}

/** A module of the Worker besides the main one: a chunk of the split build, imported as `./<name>`. */
export interface WorkerModule {
  /** Module name, relative to the main module (`chunk-<hash>.js`): the upload's part name and Miniflare's module path. */
  name: string;
  code: string;
  /** Its source map (minified builds), uploaded as `<name>.map`. */
  map?: string;
}

export interface WorkerBuild {
  /** The main module (`index.js`). */
  code: string;
  /** The source map of a minified build (`index.js.map`), uploaded with the code. */
  map?: string;
  /**
   * The other ES modules (code splitting): what is reached only through `import()` (Better Auth and ember/auth.config.ts,
   * the cookie-cache decoder, scrypt, postal-mime…) and the code those chunks share, evaluated when first imported
   * instead of in every isolate's startup (compiled then too only with the `new_module_registry` compatibility flag;
   * the legacy registry compiles every module at startup). Absent or empty: one module.
   */
  modules?: WorkerModule[];
  entry: string;
  outFile: string;
  /** All modules (maps excluded). */
  bytes: number;
  /** Of every module: the main one's code alone for a single module, else each module's name and code in order. */
  sha256: string;
  /** How the bundled Worker authenticates (decides the `Auth` DO class and its secrets at deploy). */
  auth: AuthMode;
  /**
   * Local auth's `ember.refresh` claims version and rollout (`authRefreshOptions`), what `ember deploy` compares with
   * the deployed Auth DO's, a `--prebuilt` deploy too: null when the mode is off; absent when the build did not
   * evaluate ember/auth.config.ts (an eager build without codegen's project) or the auth package is too old.
   */
  authRefresh?: RefreshDeployOptions | null;
  /**
   * Why a local-auth build has no `authRefresh`, for `ember deploy`'s "not checked" line to name the remedy: the auth
   * package predates `authRefreshOptions`, or the build was made without codegen's evaluated project (`loaded`).
   */
  authRefreshMissing?: "auth-package" | "not-evaluated";
  /**
   * #358: what codegen warns about local auth's `ember.refresh` (`authRefreshNotes`: the mode off because of
   * `disabledPaths`, an entry that matches nothing) and its `ember.jwtTtl` (`authTokenNotes`), carried so a `--prebuilt` deploy, which runs no codegen, says it too.
   */
  authRefreshNotes?: string[];
  /** The options missing in ember/auth.config.ts (`todo()`): a deploy refuses the build, a `--prebuilt` one too. */
  authTodos?: AuthTodo[];
  /** Where the built code still has a `todo()` (`authTodosLeft`), one codegen did not reach too: refused the same way. */
  authTodosLeft?: string[];
  /** The bundled runtime's directory protocol (`runtimeDirectoryProtocol`); null or absent: no bucket support. */
  directoryProtocol?: number | null;
  /** The bundled runtime's replicated tables' layout version (`runtimeReplicasLayout`); null or absent: push only. */
  replicasLayout?: number | null;
  /** The bundled runtime's due-index support (`runtimeDueIndexes`); null or absent: none (`dueRuntimeProblem`). */
  dueIndexes?: number | null;
  /** The bundled runtime's global-index support (`runtimeGlobalIndexes`); null or absent: none (`globalRuntimeProblem`). */
  globalIndexes?: number | null;
  /** The bundled runtime's support for projections (`runtimeProjections`); null or absent: none (`projectionRuntimeProblem`). */
  projections?: number | null;
  /** The bundled runtime's archive of old rows (`runtimeColdRows`); null or absent: none (`retainRuntimeProblem`). */
  coldRows?: number | null;
  /** esbuild's metafile of the build (sizes per module and input; `ember deploy` prints the main module's). */
  metafile?: esbuild.Metafile;
  /** `ember.shards` > 1 (#217 c6d) as the Worker's static settings embed it; absent at N = 1. */
  authShards?: { n: number; locationHint?: string };
}

/** Names esbuild gives the chunks of a split Worker build (`chunkNames`), next to `index.js`. */
export const CHUNK_RE = /^chunk-[A-Z0-9]+\.js$/;

/**
 * Writes a split Worker build to `outDir` (exported for tests). Every output is `index.js`, a chunk, or the map of one
 * of them: anything else (a chunk name CHUNK_RE does not know, a plugin's file) fails before anything is written,
 * instead of an upload without a module `index.js` imports. The chunks of an earlier build (content-hash names) go
 * only after this build is on disk: `outDir` then holds exactly this build, and a failed write leaves the earlier
 * build's chunks in place.
 */
export function writeWorkerOutput(outDir: string, files: ReadonlyArray<{ path: string; contents: Uint8Array; text: string }>) {
  const isModule = (n: string) => n === "index.js" || CHUNK_RE.test(n);
  const text = new Map<string, string>();
  for (const f of files) {
    if (dirname(f.path) !== resolve(outDir)) throw new Error(`internal: esbuild wrote ${relative(outDir, f.path)} outside ${outDir}`);
    text.set(basename(f.path), f.text);
  }
  const unexpected = [...text.keys()].filter((n) => !isModule(n) && !(n.endsWith(".map") && isModule(n.slice(0, -4))));
  if (unexpected.length) throw new Error(`internal: unexpected Worker build output ${unexpected.join(", ")}`);
  const code = text.get("index.js");
  if (code === undefined) throw new Error("internal: the Worker build has no index.js");
  for (const f of files) writeFileSync(f.path, f.contents);
  for (const f of readdirSync(outDir)) {
    const js = f.endsWith(".map") ? f.slice(0, -4) : f;
    if (CHUNK_RE.test(js) && !text.has(f)) rmSync(join(outDir, f), { force: true });
  }
  return { text, code };
}

export { nodeBuiltinsPlugin, WORKER_BUILD_OPTIONS } from "./worker-bundle.ts";

/** Whether the app defines `users:sync` (ember/users.ts `export const sync`), the auth outbox's function (PLAN §9). */
export function hasProfileSync(modules: LoadedProject["modules"]): boolean {
  const f = modules["users"]?.["sync"];
  return f !== undefined && f !== null;
}

/**
 * Evaluates ember/auth.config.ts in Node (as codegen does) for the settings the Worker verifies with, and checks what
 * would otherwise only fail when the Worker first loads Better Auth.
 */
async function localAuthStatic(project: Project, files: ProjectFiles, auth: Extract<AuthMode, { kind: "local" }>, loaded?: LoadedProject): Promise<{ settings: AuthStaticSettings | null; replicate: unknown; sessionEvents: boolean }> {
  const mod = await import("@freecorps/ember-auth");
  const { authStaticSettings, isEmberAuthConfig } = mod;
  const cfg = (loaded ?? (await loadProjectCode(project, files))).authConfig;
  if (!isEmberAuthConfig(cfg)) throw new Error("ember/auth.config.ts must `export default defineAuth({...})` from @freecorps/ember-auth");
  if (auth.turnstile && "plugins" in cfg && ((cfg as { plugins?: Array<{ id?: string }> }).plugins ?? []).some((p) => p.id === "captcha")) {
    throw new Error("auth: auth.turnstile (ember.json) and a captcha() plugin in auth.config.ts are mutually exclusive: keep one");
  }
  // An older @freecorps/ember-auth has no replication.
  const spec = "authReplicaSpec" in mod && typeof mod.authReplicaSpec === "function" ? mod.authReplicaSpec(cfg, { project: auth.project }) : null;
  // With an option missing (`ember dev`), the Worker embeds no settings of an incomplete config (its replicas' list is
  // there, which lets nobody in): it loads the file, which throws.
  const sessionEvents = "authSessionEvents" in mod && typeof mod.authSessionEvents === "function" && mod.authSessionEvents(cfg) !== null;
  return { settings: loaded?.authTodos?.length ? null : authStaticSettings(cfg), replicate: spec, sessionEvents };
}

/**
 * An incremental Worker build for a session (`ember dev`): one `esbuild.context()` kept between `buildWorker` calls,
 * so a rebuild only re-reads what changed. Recreated when the build options change (an ember.json edit); `dispose()`
 * at the end of the session stops it.
 */
export interface WorkerBuildContext {
  /** The esbuild options the context was made for (JSON); another set disposes it and starts a new one. */
  key: string | undefined;
  ctx: esbuild.BuildContext<{ write: false; metafile: true }> | undefined;
  /** Contexts created and builds run with them (for tests and `ember dev`'s log). */
  readonly stats: { contexts: number; rebuilds: number };
  dispose(): Promise<void>;
}

export function createWorkerBuildContext(): WorkerBuildContext {
  const c: WorkerBuildContext = {
    key: undefined,
    ctx: undefined,
    stats: { contexts: 0, rebuilds: 0 },
    async dispose() {
      const ctx = c.ctx;
      c.ctx = undefined;
      c.key = undefined;
      await ctx?.dispose();
    },
  };
  return c;
}

/** Bundles the Worker for workerd into `<outDir>/index.js` and its chunks (`<outDir>/chunk-<hash>.js`). */
/**
 * `loaded`: the project as `codegen` just evaluated it (`CodegenResult.loaded`); with local auth the build reads
 * ember/auth.config.ts from it instead of bundling and evaluating the project again. `context`: an incremental build
 * kept by the caller (`createWorkerBuildContext`, `ember dev`); without it each call is a full build.
 */
export async function buildWorker(project: Project, opts: { outDir?: string; minify?: boolean; keepNames?: boolean; files?: ProjectFiles; env?: string; loaded?: LoadedProject; context?: WorkerBuildContext } = {}): Promise<WorkerBuild> {
  const files = opts.files ?? discover(project.dir);
  let auth = authModeOf(project, files, opts.env);
  const outDir = opts.outDir ?? join(project.stateDir, "build", "worker");
  mkdirSync(outDir, { recursive: true });
  const entry = join(outDir, "entry.mjs");
  const lazy = auth?.kind === "local" && authHasLazy(project.dir);
  // Local auth evaluates the project anyway (lazy entry); the eager one only when codegen already did.
  const loaded = auth?.kind === "local" ? (opts.loaded ?? (lazy ? await loadProjectCode(project, files) : undefined)) : opts.loaded;
  if (auth?.kind === "local" && loaded) auth = { ...auth, profileSync: hasProfileSync(loaded.modules) };
  const todos = loaded?.authTodos ?? [];
  const local = auth?.kind === "local" && lazy ? await localAuthStatic(project, files, auth, loaded).catch((e) => explainAuthTodos(todos, () => { throw e; })) : null;
  if (auth?.kind === "local" && local?.sessionEvents) {
    if (!runtimeSessionEvents(project.dir)) throw new Error("auth: ember.replicate.events needs an @freecorps/ember-runtime that delivers session events (#235): update it; nothing was built");
    auth = { ...auth, sessionEvents: true };
  }
  if ((local?.replicate as { tables?: Array<{ model: string }> } | null | undefined)?.tables?.some((t) => t.model === "subscription") && !runtimeSubscriptionReplica(project.dir)) {
    throw new Error("auth: ember.replicate.subscription needs an @freecorps/ember-runtime that copies subscriptions (#235): update it; nothing was built");
  }
  // #217 c6d: N > 1 needs the object form (the build embeds N), an auth package that embeds it and a runtime that runs it.
  const asked = auth?.kind === "local" && loaded ? shardsAsked(loaded.authConfig) : 1;
  if (asked > 1 && !todos.length && (local?.settings?.shards !== asked || !runtimeAuthShards(project.dir))) {
    throw new Error(`auth: ember.shards ${asked} needs ${local?.settings?.shards === asked ? "an @freecorps/ember-runtime that runs Auth shards (#217 c6d): update it" : "defineAuth({ ... })'s object form and an @freecorps/ember-auth with ember.shards (#217 c6d)"}; nothing was built`);
  }
  const authRefresh = auth?.kind === "local" && loaded ? await refreshDeployOptions(loaded.authConfig) : undefined;
  const authRefreshMissing = auth?.kind !== "local" || authRefresh !== undefined ? undefined : loaded ? "auth-package" : "not-evaluated";
  const authRefreshNotes = auth?.kind === "local" && loaded ? await refreshNotes(loaded.authConfig) : [];
  // From `outDir`: esbuild resolves the entry's `@freecorps/ember-auth/remote` import from there, so both see one copy.
  const authStatic = auth?.kind === "remote" ? (authHasRemote(outDir) ? null : "eager") : auth?.kind !== "local" ? null : local ? local.settings : "eager";
  const runtime = runtimeHasWorkerEntry(project.dir) ? RUNTIME_WORKER_ENTRY : "@freecorps/ember-runtime";
  // Modules of actions only, as the evaluated project shows them (codegen's, or the one local auth just loaded): without
  // it (a bare `buildWorker`), every module stays static.
  const lazyMods = loaded && runtime === RUNTIME_WORKER_ENTRY && project.config.build?.lazyActions !== false && runtimeHasLazyActions(project.dir) ? lazyActionModules(loaded.modules) : new Map<string, Record<string, LazyActionMeta>>();
  writeFileSync(entry, workerEntrySource(files, auth, authStatic, local?.replicate ?? null, runtime, lazyMods));
  const outFile = join(outDir, "index.js");
  const minify = opts.minify ?? false;
  const options = {
    ...WORKER_BUILD_OPTIONS,
    entryPoints: { index: entry },
    outdir: outDir,
    // Multi-module output: every `import()` target is a chunk of its own, so a Shard isolate never evaluates Better
    // Auth nor the code behind other lazy imports (Workers evaluate a module when it is first imported). Compiling is
    // deferred too only under the new module registry (`new_module_registry`): the legacy one compiles every uploaded
    // module at startup, chunks included.
    splitting: true,
    chunkNames: "chunk-[hash]",
    write: false,
    metafile: true,
    minify,
    keepNames: opts.keepNames ?? project.config.build?.keepNames === true,
    // Deploy: libraries drop their development-only code (as wrangler's builds do), and no license comments. Better
    // Auth reads NODE_ENV through `globalThis.process.env` at runtime, which this does not change. `ember dev` keeps
    // the runtime lookup.
    ...(minify ? { define: { ...WORKER_BUILD_OPTIONS.define, "process.env.NODE_ENV": '"production"' }, legalComments: "none" as const } : {}),
    // Minified (deploy): each module's map goes up with it (`workerForm`), and each module names its map, so Cloudflare
    // remaps stack traces. Else they stay local.
    sourcemap: minify ? "linked" : "external",
    // Deploy maps carry no copy of the sources: Cloudflare remaps stack traces from names and mappings alone, and the
    // upload (and each isolate's copy of the map) stays a fraction of the size. `ember dev` keeps them for debuggers.
    ...(minify ? { sourcesContent: false } : {}),
    nodePaths: NODE_PATHS,
    absWorkingDir: project.root,
  } satisfies esbuild.BuildOptions;
  const result = opts.context ? await incremental(opts.context, options) : await esbuild.build(options);
  const { text, code } = writeWorkerOutput(outDir, result.outputFiles);
  const map = opts.minify ? text.get("index.js.map") : undefined;
  const modules: WorkerModule[] = [...text.keys()]
    .filter((n) => CHUNK_RE.test(n))
    .sort()
    .map((name) => {
      const m = opts.minify ? text.get(`${name}.map`) : undefined;
      return { name, code: text.get(name)!, ...(m !== undefined ? { map: m } : {}) };
    });
  const hash = createHash("sha256").update(code);
  for (const m of modules) hash.update(`\0${m.name}\0`).update(m.code);
  const left = authTodosLeft([code, ...modules.map((m) => m.code)], bundledInputs(result.metafile, project.root), project.root);
  const bytes = Buffer.byteLength(code) + modules.reduce((n, m) => n + Buffer.byteLength(m.code), 0);
  return {
    code,
    ...(map !== undefined ? { map } : {}),
    ...(modules.length ? { modules } : {}),
    entry,
    outFile,
    bytes,
    sha256: hash.digest("hex"),
    auth,
    ...(authRefresh !== undefined ? { authRefresh } : {}),
    ...(authRefreshMissing ? { authRefreshMissing } : {}),
    ...(authRefreshNotes.length ? { authRefreshNotes } : {}),
    ...(todos.length ? { authTodos: todos } : {}),
    ...(left ? { authTodosLeft: left } : {}),
    directoryProtocol: runtimeDirectoryProtocol(project.dir),
    replicasLayout: runtimeReplicasLayout(project.dir),
    dueIndexes: runtimeDueIndexes(project.dir),
    globalIndexes: runtimeGlobalIndexes(project.dir),
    projections: runtimeProjections(project.dir),
    coldRows: runtimeColdRows(project.dir),
    metafile: result.metafile,
    ...(local?.settings?.shards ? { authShards: { n: local.settings.shards, ...(local.settings.locationHint ? { locationHint: local.settings.locationHint } : {}) } } : {}),
  };
}

/** The `ember.shards` an evaluated auth.config.ts asks for (the function form called with no env, as codegen does). */
function shardsAsked(cfg: unknown): number {
  try {
    const c = typeof cfg === "object" && cfg !== null && "factory" in cfg ? (cfg as { factory: (env: object) => unknown }).factory({}) : cfg;
    const n = (c as { ember?: { shards?: unknown } } | null)?.ember?.shards;
    return typeof n === "number" ? n : 1;
  } catch {
    return 1;
  }
}

/** `authRefreshNotes` and `authTokenNotes` of an evaluated ember/auth.config.ts; none from an auth package without them. */
async function refreshNotes(cfg: unknown): Promise<string[]> {
  const mod = await import("@freecorps/ember-auth");
  if (cfg === undefined || cfg === null) return [];
  const config = cfg as Parameters<typeof mod.authRefreshNotes>[0];
  return [
    ...("authRefreshNotes" in mod && typeof mod.authRefreshNotes === "function" ? mod.authRefreshNotes(config) : []),
    ...("authTokenNotes" in mod && typeof mod.authTokenNotes === "function" ? mod.authTokenNotes(config) : []),
  ];
}

/** `authRefreshOptions` of an evaluated ember/auth.config.ts; undefined from an auth package without it. */
async function refreshDeployOptions(cfg: unknown): Promise<RefreshDeployOptions | null | undefined> {
  const mod = await import("@freecorps/ember-auth");
  if (!("authRefreshOptions" in mod) || typeof mod.authRefreshOptions !== "function") return undefined;
  return cfg === undefined || cfg === null ? null : mod.authRefreshOptions(cfg as Parameters<typeof mod.authRefreshOptions>[0]);
}
