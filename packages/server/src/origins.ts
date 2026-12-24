// `defineApp({ origins })` (#729): the origins, besides the Worker's own, whose pages may read what the functions' HTTP
// routes answer. The runtime writes the CORS headers from it, `@freecorps/ember-auth` adds it to Better Auth's
// `trustedOrigins`, and the CLI checks it before a deploy. docs/design/contracts.md "Origins".
import type { ObjectType, PropertyValidators } from "@freecorps/ember-values";

/** `defineApp({ origins })`: a list, or a function of the env, which has the vars that `defineApp({ env })` declares. */
export type OriginsInput<Env extends PropertyValidators = PropertyValidators> = readonly string[] | ((env: Readonly<Partial<ObjectType<Env>>>) => readonly (string | undefined)[]);

/**
 * An entry that is no exact origin. `level` "unknown": it comes from a secret, whose value was not there to check; "local":
 * it is one, of the visitor's own machine, which has no place in what is deployed.
 */
export interface OriginProblem {
  level: "error" | "unknown" | "local";
  /** Which entry, from 1; 0: the function threw, or gave no list. */
  entry: number;
  /** What is wrong. Of what a function gave, only the entry's place and the names of the variables, never the value. */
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

const HOLE = 'has "undefined" or "null" in its host: what it is made of is not set';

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
  if (/(^|[.-])(undefined|null)([.-]|$)/.test(url.hostname)) return HOLE;
  if (url.origin !== entry || !HOST.test(url.hostname)) return "is not an exact origin: scheme, host and port as a browser sends them, with no path, no slash at the end, no default port and no upper case";
  if (url.protocol === "http:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") return "is http:, which is only for localhost and 127.0.0.1";
  return null;
}

/** The visitor's own machine, whatever listens there. */
const LOCAL = /^https?:\/\/(?:(?:[^/]*\.)?localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\])(?::\d+)?$/;

/** Takes the place of a variable without a value, to see which entries it is a part of. */
const MARK = "ember-empty";

interface Read {
  origins: Set<string>;
  problems: OriginProblem[];
}

function read(input: OriginsInput, env: object, secrets: ReadonlySet<string>): Read {
  const values = new Map<string, string | undefined>();
  const hidden = new Map<string, string>();
  let mark = "";
  const view = new Proxy({} as Record<string, string | undefined>, {
    get(_, name) {
      if (typeof name !== "string") return undefined;
      if (name === mark) return MARK;
      let value = (env as Record<string, unknown>)[name];
      // Something to stand for it, by which the entry made of it is known.
      if (value === undefined && secrets.has(name)) hidden.set(name, (value = hidden.get(name) ?? `https://ember-secret-${hidden.size}.invalid`) as string);
      const text = typeof value === "string" ? value : undefined;
      // (What the function reads only because something is marked is nothing that this list is made of.)
      if (!mark) values.set(name, text);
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
  // Copied first: the function may give the same list again, with more in it.
  const entries = Array.from(list as unknown[]);
  // A variable without a value may leave no trace in a text. Asked again with something in its place, one variable at a
  // time (each of them may choose another branch, or throw), the function says which entries it is a part of.
  const glued = new Map<string, string[]>();
  for (const name of typeof input === "function" ? unset() : []) {
    mark = name;
    try {
      const again = Array.from((input as (env: unknown) => unknown[])(view));
      for (const e of again) {
        const without = typeof e === "string" && e.includes(MARK) ? e.replaceAll(MARK, "") : "";
        // (Also there as it is: then it does not need the variable.)
        if (without && !again.includes(without)) glued.set(without, [...new Set([...(glued.get(without) ?? []), name])]);
      }
    } catch {
      // (It takes no such value: then no entry has it as a part.)
    }
  }
  mark = "";
  const missing = [...values].flatMap(([name, v]) => (v === undefined ? [name] : []));
  const origins = new Set<string>();
  const problems: OriginProblem[] = [];
  // (`from`, not `forEach`: a hole in the list is an entry that is not set.)
  entries.forEach((entry, i) => {
    const text = typeof entry === "string" ? entry : "";
    const from = [...values].flatMap(([name, v]) => (v && text && (text.includes(v) || v.includes(text)) ? [name] : []));
    if (from.some((name) => hidden.has(name))) return void problems.push({ level: "unknown", entry: i + 1, message: `entry ${i + 1} comes from ${from.join(", ")}`, unset: [] });
    // (Anywhere in the host while a variable has no value: anybody may own the `shopundefined.example.com` that it makes.)
    const holed = /undefined|null/.test(text);
    const wrong = problemOf(entry) ?? (holed && missing.length ? HOLE : glued.has(text) ? "is made with a variable that has no value: put the whole origin in one variable" : null);
    const shown = !text ? "" : from.length ? `, from ${from.join(", ")},` : typeof input === "function" ? "" : ` ${JSON.stringify(text.slice(0, 200))}`;
    if (wrong === null) {
      origins.add(text);
      if (LOCAL.test(text)) problems.push({ level: "local", entry: i + 1, message: `entry ${i + 1}${shown} is an origin of the visitor's own machine`, unset: [] });
      return;
    }
    const names = !text || holed ? unset() : (glued.get(text) ?? []);
    problems.push({ level: "error", entry: i + 1, message: `entry ${i + 1}${shown} ${wrong}${named(names, " (no value: ", ")")}`, unset: names });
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
          if (p.level === "local" || logged.has(p.message)) continue;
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
