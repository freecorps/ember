/**
 * `todo("…")` in ember/auth.config.ts: an option that is still missing (#238). It throws wherever the file is loaded, so
 * no Worker and no Auth DO runs without it. Only the CLI's evaluation of the file, for the types, records it and goes on.
 */

/** What a missing option may add to the auth tables: a plugin (one element of `plugins`), or tables or fields. */
export type AuthTodoAdds = "plugin" | "tables";

/**
 * The recorder of one evaluation, put in the evaluated bundle by the CLI (`loadProjectCode`), which answers how many it
 * has. Every Worker the CLI builds has `undefined` here at build time, so its recording branch is not in the bundle:
 * nothing in a deployed Worker can turn it on.
 */
declare const __EMBER_AUTH_TODO__: ((what: string, adds: AuthTodoAdds | undefined) => number) | undefined;

/**
 * An option of `defineAuth` left to write: `emailAndPassword: todo("emailAndPassword (convex/auth.ts:12)")`. Loading
 * the file throws until the call is gone; `ember codegen` warns and goes on, and `ember deploy` refuses. `adds`:
 * `"plugin"` in place of an element of `plugins`, `"tables"` for an option that may add tables or fields; the warning then
 * says that they are not in the generated types.
 */
export function todo(what: string, adds?: AuthTodoAdds): never {
  if (typeof __EMBER_AUTH_TODO__ === "function") {
    const n = __EMBER_AUTH_TODO__(what, adds);
    // Better Auth reads every element of `plugins`: this one does nothing.
    return (adds === "plugin" ? { id: `ember-todo-${n}` } : undefined) as never;
  }
  throw new Error(`TODO(ember): ember/auth.config.ts is missing ${what}: port it (see the migration report)`);
}
