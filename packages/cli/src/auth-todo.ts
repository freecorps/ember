// The options `todo("…")` marks as missing in ember/auth.config.ts (#238): recorded while the CLI evaluates the file for
// the types, warned about by codegen and `ember dev`, and refused by every deploy. The recorder belongs to one evaluation
// (`loadProjectCode` hands it to the evaluated bundle), so evaluations that overlap never see each other's. One the
// evaluation does not reach (in a callback, behind a condition) is found in the built Worker (`authTodosLeft`).

import { readFileSync } from "node:fs";
import { relative } from "node:path";
import type { AuthTodoAdds } from "@freecorps/ember-auth";

export interface AuthTodo {
  /** The option, as the file names it. */
  what: string;
  adds?: AuthTodoAdds;
}
export type AuthTodoRecorder = (what: string, adds?: AuthTodoAdds) => number;

/** A recorder over a list: each option once, however many times the file is evaluated. Answers a number of the call's own. */
export function authTodoRecorder(todos: AuthTodo[]): AuthTodoRecorder {
  let calls = 0;
  return (what, adds) => {
    if (!todos.some((t) => t.what === what && t.adds === adds)) todos.push({ what, ...(adds ? { adds } : {}) });
    return ++calls;
  };
}

/** What `todo` of @freecorps/ember-auth has in it (todo.ts there): in a Worker's code only while something calls it. */
const AUTH_TODO_MARKER = "ember:auth-todo-left";
/**
 * Where a built Worker still has a `todo()`: the lines of the project's files that may call it, or `ember/auth.config.ts`
 * when none looks like it. Undefined: the code has none.
 */
export function authTodosLeft(code: readonly string[], inputs: readonly string[], root: string): string[] | undefined {
  if (!code.some((c) => c.includes(AUTH_TODO_MARKER))) return undefined;
  const places = inputs.flatMap((input) => {
    const file = relative(root, input);
    if (file.startsWith("..") || file.includes("node_modules") || !/\.[cm]?[jt]sx?$/.test(file)) return [];
    const text = readFileSync(input, "utf8");
    if (!text.includes("@freecorps/ember-auth")) return [];
    return text.split("\n").flatMap((line, i) => (/\b(?:todo|emberTodo)\s*\(/.test(line) ? [`${file}:${i + 1}`] : []));
  });
  return places.length ? places : ["ember/auth.config.ts"];
}

const list = (todos: readonly AuthTodo[]): string => todos.map((t) => `\n  - ${t.what}`).join("");

/** Codegen's warning for one of them. */
export const authTodoWarning = (t: AuthTodo): string =>
  `ember/auth.config.ts is missing ${t.what}: port it (see the migration report). Until then auth does not load and nothing deploys${t.adds ? `; ${t.adds === "plugin" ? "the plugin's tables and fields" : "the tables or fields it adds"} are not in the generated types` : ""}`;

/** Runs `run`; an error once something is missing also names it, since that may be what the code (a plugin) fails without. */
export function explainAuthTodos<T>(todos: readonly AuthTodo[], run: () => T): T {
  try {
    return run();
  } catch (e) {
    if (!todos.length || e instanceof AuthTodoError) throw e;
    throw new AuthTodoError(`${e instanceof Error ? e.message : String(e)}\nThis may be because ember/auth.config.ts is missing:${list(todos)}`, { cause: e });
  }
}
class AuthTodoError extends Error {
  override readonly name = "AuthTodoError";
}

const UNREACHED = "in a callback (a hook, `sendVerificationEmail`), where a throw may leave open what it stands for, or behind a condition";
const lines = (places: readonly string[]): string => places.map((p) => `\n  - ${p}`).join("");
const NAMESPACE = '(With no call left, look for `import * as auth from "@freecorps/ember-auth"` read by a computed name, `auth[name]`: it keeps todo() in the Worker. Import by name.)';
/** `ember dev`'s warning for a `todo()` only the build shows. */
export const authTodosLeftWarning = (places: readonly string[]): string =>
  `a todo() that codegen did not reach is left in ember/auth.config.ts or what it imports, ${UNREACHED}: port it (see the migration report). Until then nothing deploys: ${places.join(", ")}. ${NAMESPACE}`;

/** Before any upload: a Worker without them would refuse every request of its auth, or be open where they closed it. */
export function refuseAuthTodos(todos: readonly AuthTodo[] | undefined, left?: readonly string[]): void {
  if (todos?.length) {
    // A build knows every line; right after codegen, before one, only what ran is known.
    const more = left
      ? `\nThe lines that may call todo(), one that codegen did not reach (${UNREACHED}) too:${lines(left)}`
      : "\n(One in a callback or behind a condition is not in this list: the deploy names it once these are gone.)";
    throw new AuthTodoError(`nothing was deployed: ember/auth.config.ts is missing ${todos.length === 1 ? "an option" : `${todos.length} options`}. Port each one, then remove its todo():${list(todos)}${more}`);
  }
  if (left) {
    throw new AuthTodoError(
      `nothing was deployed: the built Worker still has a todo() of ember/auth.config.ts or what it imports. Codegen did not reach it: it is ${UNREACHED}. Port what it stands for, then remove it:${lines(left)}\n${NAMESPACE}`,
    );
  }
}
