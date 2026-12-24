// `defineApp({ origins })` before the app runs (#729): at run time an entry that is no exact origin is left out, so that a
// missing variable takes no app down; `ember dev` and `ember deploy` are where it is an error.
import type { AppDefinition, AppOrigins, OriginProblem } from "@freecorps/ember-server";

/** The option of the evaluated app; undefined also for an `@freecorps/ember-server` that has none. */
export const originsOf = (app: unknown): AppOrigins | undefined => (app as AppDefinition | undefined)?.origins;

/** An entry of `defineApp({ origins })` is no exact origin, or its variable has no value. */
export class OriginsError extends Error {
  override readonly name = "OriginsError";
  constructor(problems: readonly OriginProblem[], fix: string) {
    super(`defineApp({ origins }): ${problems.map((p) => p.message).join("; ")}.${fix}`);
  }
}

const unsetIn = (problems: readonly OriginProblem[]) => [...new Set(problems.flatMap((p) => p.unset))];

/** `ember dev`: refuses the list as `.dev.vars` makes it. */
export function refuseOrigins(origins: AppOrigins | undefined, vars: Record<string, string>, file: string): void {
  const problems = (origins?.check(vars) ?? []).filter((p) => p.level !== "local");
  const unset = unsetIn(problems);
  if (problems.length) throw new OriginsError(problems, unset.length ? `\n  Set ${unset.join(", ")} in ${file}, such as ${unset[0]}=http://localhost:3000` : "");
}

/**
 * `ember deploy`: refuses it as the Worker will have it, before anything is uploaded, and returns what to warn of: an entry
 * that comes from a secret (`secrets`: their names; nobody can read the values), one of the visitor's own machine and, with
 * `allowMissing`, one without a value.
 */
export function deployOrigins(origins: AppOrigins | undefined, vars: Record<string, string>, secrets: Iterable<string>, o: { env: string; allowMissing?: boolean | undefined }): string[] {
  const problems = origins?.check(vars, secrets) ?? [];
  const lets = (p: OriginProblem) => p.level !== "error" || (!!o.allowMissing && p.unset.length > 0);
  const refused = problems.filter((p) => !lets(p));
  const unset = unsetIn(refused);
  if (refused.length) {
    throw new OriginsError(
      refused,
      unset.length
        ? `\n  Set ${unset.join(", ")} as a var in ember.json (\`ember env set ${unset[0]} <value> --var --env ${o.env}\`: an origin is no secret),\n  or deploy anyway with --allow-missing-env (the origin is left out: its pages cannot call Ember over HTTP).`
        : "",
    );
  }
  return problems.map((p) => (p.level === "local" ? `${p.message}: whatever listens there on a visitor's machine is let in. Leave it to \`ember dev\`, with a variable of its .dev.vars` : p.level === "unknown" ? `${p.message}, a secret: whether it is an exact origin could not be checked. If it is not, it is left out at run time, and logged` : `${p.message}: it is left out (--allow-missing-env)`));
}
