// The options `todo("…")` marks as missing in ember/auth.config.ts (#238): recorded while the CLI evaluates the file for
// the types, warned about by codegen and `ember dev`, and refused by every deploy. The recorder belongs to one evaluation
// (`loadProjectCode` hands it to the evaluated bundle), so evaluations that overlap never see each other's.

import type { AuthTodoAdds } from "@freecorps/ember-auth";

export interface AuthTodo {
  /** The option, as the file names it. */
  what: string;
  adds?: AuthTodoAdds;
}
export type AuthTodoRecorder = (what: string, adds?: AuthTodoAdds) => number;

/** A recorder over a list: each option once, however many times the file is evaluated. Answers its place in the list. */
export function authTodoRecorder(todos: AuthTodo[]): AuthTodoRecorder {
  return (what, adds) => {
    const at = todos.findIndex((t) => t.what === what && t.adds === adds);
    return at >= 0 ? at + 1 : todos.push({ what, ...(adds ? { adds } : {}) });
  };
}

const list = (todos: readonly AuthTodo[]): string => todos.map((t) => `\n  - ${t.what}`).join("");

/** Codegen's warning for one of them. */
export const authTodoWarning = (t: AuthTodo): string =>
  `ember/auth.config.ts is missing ${t.what}: port it (see the migration report). Until then auth does not load and nothing deploys${t.adds ? `; ${t.adds === "plugin" ? "the plugin's tables and fields" : "the tables or fields it adds"} are not in the generated types` : ""}`;

/** Runs `run`; an error once something is missing names it, since it may be what the code (a plugin) fails without. */
export function explainAuthTodos<T>(todos: readonly AuthTodo[], run: () => T): T {
  try {
    return run();
  } catch (e) {
    if (!todos.length || e instanceof AuthTodoError) throw e;
    throw new AuthTodoError(`ember/auth.config.ts is missing what follows, and the rest of it does not evaluate without it (${e instanceof Error ? e.message : String(e)}):${list(todos)}`, { cause: e });
  }
}
class AuthTodoError extends Error {
  override readonly name = "AuthTodoError";
}

/** Before any upload: a Worker without them would refuse every request of its auth, or be open where they closed it. */
export function refuseAuthTodos(todos: readonly AuthTodo[] | undefined): void {
  if (todos?.length) throw new AuthTodoError(`nothing was deployed: ember/auth.config.ts is missing ${todos.length === 1 ? "an option" : `${todos.length} options`}. Port each one, then remove its todo():${list(todos)}`);
}
