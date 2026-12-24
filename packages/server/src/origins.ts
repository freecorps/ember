// `defineApp({ origins })` (#729): the origins, besides the Worker's own, whose pages may read what the functions' HTTP
// routes answer. The runtime writes the CORS headers from it, `@freecorps/ember-auth` adds it to Better Auth's
// `trustedOrigins`, and the CLI checks it before a deploy. docs/design/contracts.md "Origins".
import type { ObjectType, PropertyValidators } from "@freecorps/ember-values";

/** `defineApp({ origins })`: a list, or a function of the env, which has the vars that `defineApp({ env })` declares. */
export type OriginsInput<Env extends PropertyValidators = PropertyValidators> = readonly string[] | ((env: Readonly<Partial<ObjectType<Env>>>) => readonly (string | undefined)[]);

/** An entry that is no exact origin. `level` "unknown": it comes from a secret, whose value was not there to check. */
export interface OriginProblem {
  level: "error" | "unknown";
  /** Which entry, from 1; 0: the function threw, or gave no list. */
  entry: number;
  /** What is wrong. A value that came from the env is not in it, only the names of the variables. */
  message: string;
  /** The variables without a value that it may come from. */
  unset: string[];
}

export interface AppOrigins {
  /**
   * The exact origins of the list in this env. Never throws, and never holds what is not one: such an entry is left out
   * and logged, once in the life of the isolate.
   */
  allowed(env: object): ReadonlySet<string>;
  /** What is wrong with the list in this env. `secrets`: names that have a value which is not known here. */
  check(env: object, secrets?: Iterable<string>): OriginProblem[];
}

const HOST = /^(?:[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)*|\[[0-9a-f:.]+\])$/;

/** Why `entry` is not an exact origin, or null when it is one. Never repaired: a slash too many is not taken off. */
function problemOf(entry: unknown): string | null {
  if (entry === undefined || entry === null || entry === "") return "is not set";
  if (typeof entry !== "string") return "is not a string";
  if (entry === "null") return '"null" is the origin of any sandboxed page: it cannot be allowed';
  if (entry.includes("*")) return "has a wildcard: each origin has to be named";
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return "is not an origin, such as https://app.example.com";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "has to start with https://";
  // `https://${env.HOST}` without a HOST.
  if (/(^|[.-])(undefined|null)([.-]|$)/.test(url.hostname)) return `has "undefined" or "null" in its host: what it is made of is not set`;
  if (url.origin !== entry || !HOST.test(url.hostname)) return "is not an exact origin: scheme, host and port as a browser sends them, with no path, no slash at the end, no default port and no upper case";
  if (url.protocol === "http:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") return "is http:, which is only for localhost and 127.0.0.1";
  return null;
}

interface Read {
  origins: Set<string>;
  problems: OriginProblem[];
}

function read(input: OriginsInput, env: object, secrets: ReadonlySet<string>): Read {
  const values = new Map<string, string | undefined>();
  const hidden = new Map<string, string>();
  const view = new Proxy({} as Record<string, string | undefined>, {
    get(_, name) {
      if (typeof name !== "string") return undefined;
      let value = (env as Record<string, unknown>)[name];
      // Something to stand for it, by which the entry made of it is known.
      if (value === undefined && secrets.has(name)) hidden.set(name, (value = hidden.get(name) ?? `https://ember-secret-${hidden.size}.invalid`) as string);
      const text = typeof value === "string" ? value : undefined;
      values.set(name, text);
      return text;
    },
  });
  const unset = () => [...values].flatMap(([name, v]) => (v ? [] : [name]));
  let list: unknown = input;
  if (typeof input === "function") {
    try {
      list = (input as (env: unknown) => unknown)(view);
    } catch (e) {
      // (Not its message, which may hold the value of a variable.)
      const level = hidden.size ? "unknown" : "error";
      return { origins: new Set(), problems: [{ level, entry: 0, message: `the function threw ${e instanceof Error ? e.name : "a value"}${named([...values.keys()], " after reading ")}`, unset: unset() }] };
    }
  }
  if (!Array.isArray(list)) return { origins: new Set(), problems: [{ level: "error", entry: 0, message: "the function did not return a list", unset: [] }] };
  const origins = new Set<string>();
  const problems: OriginProblem[] = [];
  // (`from`, not `forEach`: a hole in the list is an entry that is not set.)
  Array.from(list as unknown[]).forEach((entry, i) => {
    const text = typeof entry === "string" ? entry : "";
    const from = [...values].flatMap(([name, v]) => (v && text && (text.includes(v) || v.includes(text)) ? [name] : []));
    if (from.some((name) => hidden.has(name))) return void problems.push({ level: "unknown", entry: i + 1, message: `entry ${i + 1} comes from ${from.join(", ")}`, unset: [] });
    const wrong = problemOf(entry);
    if (wrong === null) return void origins.add(text);
    const missing = !text || /undefined|null/.test(text) ? unset() : [];
    const shown = !text ? "" : from.length ? `, from ${from.join(", ")},` : values.size ? "" : ` ${JSON.stringify(text.slice(0, 200))}`;
    problems.push({ level: "error", entry: i + 1, message: `entry ${i + 1}${shown} ${wrong}${named(missing, " (no value: ", ")")}`, unset: missing });
  });
  return { origins, problems };
}

const named = (names: string[], before: string, after = "") => (names.length ? before + names.join(", ") + after : "");

/** What `defineApp({ origins })` keeps: undefined without the option. An entry never makes it throw (`check` tells). */
export function appOrigins(input: unknown): AppOrigins | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== "function" && !Array.isArray(input)) throw new Error('defineApp: origins must be a list of origins (["https://app.example.com"]) or a function of the env that returns one');
  const given = (typeof input === "function" ? input : [...(input as unknown[])]) as OriginsInput;
  const known = new WeakMap<object, ReadonlySet<string>>();
  const logged = new Set<string>();
  return Object.freeze({
    allowed(env: object) {
      let origins = known.get(env);
      if (!origins) {
        const now = read(given, env, new Set());
        for (const p of now.problems) {
          if (logged.has(p.message)) continue;
          logged.add(p.message);
          console.error(`ember: defineApp({ origins }): ${p.message}: ${p.entry ? "it is left out" : "no other origin is allowed"}`);
        }
        known.set(env, (origins = now.origins));
      }
      return origins;
    },
    check: (env: object, secrets: Iterable<string> = []) => read(given, env, new Set(secrets)).problems,
  });
}
