// The module-level `env` of `./_generated/server` (#245): `import { env } from "./_generated/server"`, typed like an
// action's `ctx.env` and readable outside a function's ctx (module scope, helpers, HTTP actions). It reads the source
// the host installs (`setEnvSource`: the runtime installs `cloudflare:workers`' env, without its internal bindings),
// else `process.env` where there is one (codegen and Node tests), and checks a declared var on read (`EnvMissing`).
//
// Queries and mutations are deterministic functions of the database, and their results reach clients: inside one
// (`deterministicSection`, entered by the engine around their synchronous run, triggers included) only the vars the
// app lists in `defineApp({ publicEnv })` are readable; any other read throws `EnvNotPublic`. Because those handlers
// are synchronous (PLAN D6), the section is exactly the handler's run: no action code can run inside it.
//
// The state lives on `globalThis` under a registered symbol, so two copies of this package in one isolate (an app's
// `_generated/server` and the runtime resolving different files) share one source and one section.

import { validate, type Shape } from "@freecorps/ember-values";
import { EmberError } from "./errors.ts";
import { syncRun } from "./sync-value.ts";

/**
 * What a module-level `env` checks reads against: the app's `defineApp({ env, publicEnv })`, as codegen prints it into
 * `./_generated/server.js` (plain data: importing `ember.config.ts` there would pull the app's components into every
 * bundle that imports a function module, an offline client's included).
 */
export interface EnvDeclaration {
  readonly env?: Readonly<Record<string, { readonly shape: Shape; readonly optional: boolean }>>;
  readonly publicEnv?: readonly string[];
}

/** `defineApp({ env, publicEnv })` as an `EnvDeclaration` (codegen, tests). */
export function envDeclarationOf(app: { env?: Record<string, { shape: Shape; isOptional: string }>; publicEnv?: readonly string[] } | undefined): EnvDeclaration {
  const env = Object.fromEntries(Object.entries(app?.env ?? {}).map(([k, v]) => [k, { shape: v.shape, optional: v.isOptional === "optional" }]));
  return { env, publicEnv: [...(app?.publicEnv ?? [])] };
}

type Section = "query" | "authorize" | "mutation" | "projection";

interface EnvState {
  /** The host's env (bindings and vars), or null: `process.env` then. */
  source: (() => Record<string, unknown>) | null;
  /** Codegen evaluating the app's code (`setEnvSource(..., { placeholders: true })`): unset vars read as placeholders. */
  placeholders: boolean;
  /** The kind of the query, mutation or projection running now (synchronously), or null; `fn` its name. */
  section: Section | null;
  fn: string;
}

const SLOT = Symbol.for("ember.moduleEnv");
const state: EnvState = ((globalThis as Record<symbol, unknown>)[SLOT] as EnvState | undefined) ?? { source: null, placeholders: false, section: null, fn: "" };
(globalThis as Record<symbol, unknown>)[SLOT] = state;

/** A source and its mode, as `setEnvSource` takes and returns them. */
export interface EnvSource {
  readonly source: (() => Record<string, unknown>) | null;
  /**
   * For codegen, which evaluates the app's code on a machine that may not have its secrets: an unset var reads as ""
   * (an optional declared one as undefined) instead of throwing `EnvMissing`, so module scope that builds a client
   * from a secret (`new Client(env.KEY)`) evaluates.
   */
  readonly placeholders?: boolean;
}

/**
 * The env a module-level `env` reads (the runtime installs `cloudflare:workers`' env, without its internal bindings).
 * A `null` source goes back to `process.env`. Returns the previous one. Host code only.
 */
export function setEnvSource(source: (() => Record<string, unknown>) | null, opts: { placeholders?: boolean } = {}): EnvSource {
  const previous = { source: state.source, placeholders: state.placeholders };
  state.source = source;
  state.placeholders = opts.placeholders === true;
  return previous;
}

/**
 * Runs `run` as the synchronous body of query or mutation `fn`: a module-level `env` read inside it may only name a
 * `publicEnv` var (a projection's `map` none at all), and a Promise that `syncValue` refused inside it fails it (sync-value.ts). Nested sections
 * (`ctx.runQuery`, `ctx.runMutation`) restore the outer one.
 */
export function deterministicSection<R>(kind: Section, fn: string, run: () => R): R {
  const outerKind = state.section;
  const outerFn = state.fn;
  state.section = kind;
  state.fn = fn;
  try {
    return syncRun(kind, fn, run);
  } finally {
    state.section = outerKind;
    state.fn = outerFn;
  }
}

const UNSET = Symbol.for("ember.env.unset");
/**
 * @internal Marks a source of `setEnvSource` as one where a declared var that is not set reads as `undefined`, as with
 * `process.env`, and does not throw `EnvMissing`. For `convexTest`, whose suites count on it.
 */
export const unsetIsUndefined = <T extends () => Record<string, unknown>>(source: T): T => Object.defineProperty(source, UNSET, { value: true });
/** @internal */
export const isUnsetUndefined = (source: EnvSource["source"]): boolean => source !== null && (source as { [UNSET]?: unknown })[UNSET] === true;

function sourceEnv(): Record<string, unknown> {
  if (state.source) return state.source();
  const p = (globalThis as { process?: { env?: Record<string, unknown> } }).process;
  return p?.env ?? {};
}

const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const IGNORED = new Set<PropertyKey>(["then", "toJSON", "constructor", "__proto__"]);

/**
 * The module-level `env` of `./_generated/server` (codegen passes the app's declaration). A declared var is checked on read (missing or invalid →
 * `EnvMissing`); bindings and undeclared vars pass through, as in `ctx.env`. Inside a query or mutation, only a
 * `publicEnv` var is readable (`EnvNotPublic` otherwise).
 */
export function moduleEnv(declaration: EnvDeclaration = {}): Record<string, unknown> {
  const d = declaration;
  /** What a query or mutation may read. A projection nothing: another value would not make its rows due, and they would stay as they are. */
  const visible = (): readonly string[] => (state.section === "projection" ? [] : (d.publicEnv ?? []));
  const hidden = (prop: string): boolean => state.section !== null && !visible().includes(prop);
  const read = (prop: string): unknown => {
    if (hidden(prop)) {
      throw new EmberError(
        "EnvNotPublic",
        `${state.section} ${state.fn} read env ${prop}: ${state.section === "projection" ? "map may read none, since a change of it would not make the row due" : "queries and mutations may read only the vars listed in defineApp({ publicEnv }) (read others in an action)"}`,
        { name: prop },
      );
    }
    const value = sourceEnv()[prop];
    const v = d.env && Object.hasOwn(d.env, prop) ? d.env[prop] : undefined;
    if (value === undefined && state.placeholders) return v?.optional || !ENV_NAME.test(prop) ? undefined : "";
    if (!v) return value;
    if (value === undefined && (v.optional || isUnsetUndefined(state.source))) return undefined;
    const r = validate(v.shape, value);
    if (value === undefined || !r.ok) {
      throw new EmberError(
        "EnvMissing",
        value === undefined ? `env ${prop} is not set: \`ember env set ${prop}\` (or add it to .dev.vars for ember dev)` : `env ${prop} is invalid: ${r.ok ? "" : r.message}`,
      );
    }
    return value;
  };
  return new Proxy(
    {},
    {
      get: (_, prop) => (typeof prop === "symbol" || IGNORED.has(prop) ? undefined : read(prop)),
      // Membership answers without throwing (Gitar, #471): a var a query may not read is absent there; a declared var
      // is present when set, valid or not (reading an invalid one throws `EnvMissing`).
      has: (_, prop) => typeof prop === "string" && !hidden(prop) && (state.placeholders ? read(prop) : sourceEnv()[prop]) !== undefined,
      set: () => false,
      defineProperty: () => false,
      deleteProperty: () => false,
      // What `Object.keys(env)` / `{ ...env }` list: the declared vars (in a query or mutation, its public ones) that
      // read without an error, so enumerating never throws for a var the code does not read (Gitar, #471).
      ownKeys: () => {
        const names = state.section ? [...visible()] : Object.keys(d.env ?? {});
        return names.filter((k) => {
          try {
            return read(k) !== undefined;
          } catch {
            return false;
          }
        });
      },
      getOwnPropertyDescriptor: (_, prop) => {
        if (typeof prop === "symbol" || hidden(prop)) return undefined;
        const value = read(prop);
        return value === undefined ? undefined : { value, enumerable: true, configurable: true, writable: false };
      },
    },
  );
}
