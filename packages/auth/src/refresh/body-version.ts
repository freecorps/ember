/**
 * The output schema of `/get-session` and its version `bv` (docs/design/get-session-worker.md §1.2, G11; #217 Q12): the
 * field names Better Auth outputs for the session and the user (`getFields(options, model, "output")`), and the names
 * each output drops (`returned: false`; the cookie cache drops only `session.additionalFields`' own). `bv` is folded
 * into the claims version (`cv = <claimsVersion>[:<cookieCacheVersion>]~b<bv>`), so a change rolls out like a
 * `claimsVersion` bump; a hide or removal applies at once (`feed.ts`' `recordClaimsVersion`). The Auth DO and `ember
 * deploy` (codegen) compute it from the same resolved options: Better Auth is loaded here.
 */
import type { BetterAuthOptions } from "better-auth";
import { getAuthTables } from "better-auth/db";
import { sha256 } from "@noble/hashes/sha2.js";
import { b64url } from "./wire.ts";
import { workerRefreshOffReason } from "../disabled-paths.ts";

type Fields = Record<string, { returned?: unknown } | undefined>;

/** `[sessionFields, userFields, sessionHidden, sessionCcHidden, userHidden]`, the JSON `bv` hashes. */
export type OutputSchema = [session: string[], user: string[], sessionHidden: string[], sessionCcHidden: string[], userHidden: string[]];

/** The names `/get-session` can show, per output: the session body, the session in `session_data`, the user. */
export type VisibleNames = [session: string[], sessionCc: string[], user: string[]];

/** Better Auth's `getFields(options, model, "output")` (`db/schema.mjs`): core, then `additionalFields`, then plugins. */
function outputFields(options: BetterAuthOptions, model: "session" | "user"): Fields {
  let schema: Fields = { ...((getAuthTables(options)[model]?.fields ?? {}) as Fields), ...((options[model]?.additionalFields ?? {}) as Fields) };
  for (const p of options.plugins ?? []) {
    const f = (p as { schema?: Record<string, { fields?: Fields } | undefined> }).schema?.[model]?.fields;
    if (f) schema = { ...schema, ...f };
  }
  return schema;
}

const hiddenIn = (f: Fields) => Object.keys(f).filter((k) => f[k]?.returned === false);

/** The output schema of `options` (§1.2). */
export function outputSchemaOf(options: BetterAuthOptions): OutputSchema {
  const session = outputFields(options, "session");
  const user = outputFields(options, "user");
  return [Object.keys(session), Object.keys(user), hiddenIn(session), hiddenIn((options.session?.additionalFields ?? {}) as Fields), hiddenIn(user)];
}

/** `bv`: base64url of the first 16 bytes of SHA-256 of the schema's JSON. */
export function bodyVersionOf(schema: OutputSchema): string {
  return b64url(sha256(new TextEncoder().encode(JSON.stringify(schema))).subarray(0, 16));
}

/** The claims version with `bv` folded in (§1.2): `<cv>~b<bv>`. */
export const withBodyVersion = (cv: string, schema: OutputSchema): string => `${cv}~b${bodyVersionOf(schema)}`;

/** Each output's names minus its hidden ones. */
export function visibleNamesOf([session, user, sessionHidden, sessionCcHidden, userHidden]: OutputSchema): VisibleNames {
  const minus = (all: string[], hidden: string[]) => all.filter((n) => !hidden.includes(n));
  return [minus(session, sessionHidden), minus(session, sessionCcHidden), minus(user, userHidden)];
}

/**
 * Why the Auth DO serves no grant body although the static probe turned the path on (G5 with #358's rule; review A of
 * #364, B2): Better Auth's resolved options (`(await auth.$context).options`, a plugin's `init` merged in) disable
 * `/get-session`, or give it another output schema than the config's, which `bv` and the body's guard were computed
 * from. Null: none.
 */
export function resolvedGetSessionOffReason(resolved: BetterAuthOptions, options: BetterAuthOptions): string | null {
  return (
    workerRefreshOffReason(resolved.disabledPaths, "/get-session") ??
    (JSON.stringify(outputSchemaOf(resolved)) !== JSON.stringify(outputSchemaOf(options)) ? "a plugin's init changes /get-session's output schema" : null)
  );
}

/** The names a change hides or removes (§1.2): visible in `before`, missing from the same list `after`. */
export function hiddenSince(before: VisibleNames, after: VisibleNames): string[] {
  const out = new Set<string>();
  const labels = ["session", "session", "user"];
  before.forEach((names, i) => {
    for (const n of names) if (!after[i]!.includes(n)) out.add(`${labels[i]}.${n}`);
  });
  return [...out].sort();
}
