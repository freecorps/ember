/**
 * `todo("…")` in ember/auth.config.ts: an option that is still missing (#238). It throws where it runs: as the file loads
 * for an option, so auth does not start without it. Only the CLI's evaluation of the file, for the types, records it and
 * goes on.
 */

/** What a missing option may add to the auth tables: a plugin (one element of `plugins`), or tables or fields. */
export type AuthTodoAdds = "plugin" | "tables";

/**
 * The recorder of one evaluation, put in the evaluated bundle by the CLI (`loadProjectCode`), which answers a number of
 * this call's own. Every Worker the CLI builds has `undefined` here at build time, so its recording branch is not in the bundle:
 * nothing in a deployed Worker can turn it on. `@freecorps/ember-auth/test` has one of its own (`test-todos.ts`).
 */
declare const __EMBER_AUTH_TODO__: ((what: string, adds: AuthTodoAdds | undefined) => number) | undefined;

/**
 * In the Worker's code while something calls `todo` (esbuild drops the function otherwise): what `ember deploy` looks for
 * in the build (`AUTH_TODO_MARKER` of the CLI's auth-todo.ts, which may be of another version: never change the text).
 */
const MARKER = "ember:auth-todo-left";

/**
 * An option of `defineAuth` left to write: `emailAndPassword: todo("emailAndPassword (convex/auth.ts:12)")`. It throws
 * where it runs. `ember codegen` warns about the ones it reaches and goes on, and `ember deploy` refuses while the code
 * has any, one inside a callback or behind a condition too. (There a throw is not a refusal: Better Auth only logs the
 * error of an `async` `sendVerificationEmail`, and the user of an `after` hook that throws is already stored.) `adds`:
 * `"plugin"` in place of an element of `plugins`, `"tables"` for an option that may add tables or fields; the warning then
 * says that they are not in the generated types.
 */
export function todo(what: string, adds?: AuthTodoAdds): never {
  if (typeof __EMBER_AUTH_TODO__ === "function") {
    const n = __EMBER_AUTH_TODO__(what, adds);
    // Better Auth reads every element of `plugins`: this one does nothing.
    return (adds === "plugin" ? { id: `ember-todo-${n}` } : undefined) as never;
  }
  throw missingOption(what);
}
/** @internal What `todo()` throws. */
export const missingOption = (what: string): Error => new Error(`TODO(ember): ember/auth.config.ts is missing ${what}: port it (see the migration report)`, { cause: MARKER });

/** Whether a plugin is what `todo("…", "plugin")` stands in with, in the CLI's evaluation; never in a Worker. */
export function isMissingPlugin(id: string): boolean {
  return typeof __EMBER_AUTH_TODO__ === "function" && /^ember-todo-\d+$/.test(id);
}
