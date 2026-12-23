// The fields of Better Auth's rows that a converted write may set (better-auth.ts, docs/design/auth-commands.md §13).
// Convex's component checked a write's fields, and that a unique value was free, inside the app's mutation. An Auth
// command is checked after the mutation committed, so what it would refuse has to be known before: here, from the
// models of Better Auth and its plugins and the `additionalFields` of the app's options, and when the mutation runs, from
// the same list in the generated authCompat.ts (auth-compat.ts).

import ts from "typescript";
import { skipOuter, type Analysis } from "./analyze.ts";
import { literalsOf, nameOf } from "./auth-config.ts";

export interface AuthField {
  /** What it holds: `string`, `number` (a date too, in ms), `boolean`, `string[]`, `number[]`, or `=a|b` (one of these texts). */
  type: string;
  /** `!`: a new row needs it. `=`: never null, with a default. `?`: may be null or missing. */
  need: "!" | "=" | "?";
  unique: boolean;
  /** False: Better Auth sets it, not its callers (`input: false`). */
  input: boolean;
}
export type AuthFields = ReadonlyMap<string, AuthField>;

/** `name:type`, then `!` or `=` (`AuthField.need`; neither: `?`), `#` when unique and `~` when `input: false`. */
const spec = (text: string): Array<[string, AuthField]> =>
  text.split(" ").map((s) => {
    const [, name, type, flags] = /^(\w+):(\w+)(.*)$/.exec(s)!;
    return [name!, { type: type!, need: flags!.includes("!") ? "!" : flags!.includes("=") ? "=" : "?", unique: flags!.includes("#"), input: !flags!.includes("~") }];
  });
/**
 * What each plugin (`""`: Better Auth itself) gives a model that Auth commands write: `getAuthTables` of better-auth, which
 * a test holds this equal to. A field a plugin that is not on would add is not in Better Auth's table, whatever the Convex
 * component's own table had.
 */
export const AUTH_FIELDS: ReadonlyArray<readonly [plugin: string, model: string, fields: string]> = [
  ["", "user", "name:string! email:string!# emailVerified:boolean=~ image:string createdAt:number= updatedAt:number="],
  ["", "session", "expiresAt:number! token:string!# createdAt:number= updatedAt:number! ipAddress:string userAgent:string userId:string!"],
  ["admin", "user", "role:string~ banned:boolean~ banReason:string~ banExpires:number~"],
  ["admin", "session", "impersonatedBy:string~"],
  ["username", "user", "username:string# displayUsername:string"],
  ["phoneNumber", "user", "phoneNumber:string# phoneNumberVerified:boolean~"],
  ["anonymous", "user", "isAnonymous:boolean~"],
  ["twoFactor", "user", "twoFactorEnabled:boolean~"],
  ["organization", "session", "activeOrganizationId:string~"],
  ["organization", "organization", "name:string! slug:string!# logo:string createdAt:number! metadata:string"],
  ["organization", "member", "organizationId:string! userId:string! role:string= createdAt:number!"],
  ["organization", "invitation", "organizationId:string! email:string! role:string status:string= expiresAt:number! createdAt:number= inviterId:string!"],
  ["teams", "session", "activeTeamId:string~"],
  ["teams", "invitation", "teamId:string"],
  ["teams", "team", "name:string! memberCount:number=~ organizationId:string! createdAt:number! updatedAt:number"],
  ["teams", "teamMember", "teamId:string! userId:string! membershipKey:string#~ createdAt:number"],
  ["dynamicAccessControl", "organizationRole", "organizationId:string! role:string! permission:string! createdAt:number= updatedAt:number"],
  ["stripe", "user", "stripeCustomerId:string~"],
  ["stripe", "organization", "stripeCustomerId:string~"],
  [
    "stripe",
    "subscription",
    "plan:string! referenceId:string!~ stripeCustomerId:string~ stripeSubscriptionId:string~ status:string~ periodStart:number periodEnd:number trialStart:number trialEnd:number cancelAtPeriodEnd:boolean cancelAt:number canceledAt:number endedAt:number seats:number billingInterval:string stripeScheduleId:string~",
  ],
];
/** The models an organization's shard writes: there, Better Auth refuses their `input: false` fields. */
export const TENANT_MODELS: ReadonlySet<string> = new Set(["organization", "member", "invitation", "team", "teamMember", "organizationRole"]);

/** The fields of `model` with these plugins on, and the ones the app declared; undefined: Better Auth has no such model here. */
export function authFields(model: string, plugins: ReadonlySet<string>, declared: ReadonlyArray<readonly [string, AuthField]>): AuthFields | undefined {
  const own = AUTH_FIELDS.filter(([p, m]) => m === model && (p === "" || plugins.has(p)));
  return own.length ? new Map([...declared, ...own.flatMap(([, , fields]) => spec(fields))]) : undefined;
}

const property = (o: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined => {
  const p = o.properties.find((x) => nameOf(x) === name);
  return p && (ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined);
};
/**
 * The `additionalFields` at `path` of an options object (`["user"]`, `["schema", "member"]`). One that cannot be read
 * whole is left out, so a write that names it is reported.
 */
export function declaredFields(a: Analysis, options: ts.Expression | undefined, path: readonly string[]): Array<[string, AuthField]> {
  let at = options;
  for (const key of [...path, "additionalFields"]) {
    const o = at && literalsOf(a, at, ts.isObjectLiteralExpression);
    at = o?.length === 1 ? property(o[0]!, key) : undefined;
  }
  const list = at && literalsOf(a, at, ts.isObjectLiteralExpression);
  if (list?.length !== 1) return [];
  return list[0]!.properties.flatMap((p): Array<[string, AuthField]> => {
    const name = nameOf(p);
    const value = ts.isPropertyAssignment(p) ? literalsOf(a, p.initializer, ts.isObjectLiteralExpression) : undefined;
    if (name === undefined || value?.length !== 1 || value[0]!.properties.some((x) => nameOf(x) === undefined)) return [];
    const field = value[0]!;
    const type = typeOf(property(field, "type"));
    if (type === undefined) return [];
    const is = (key: string, kind: ts.SyntaxKind) => property(field, key)?.kind === kind;
    return [
      [
        name,
        {
          type,
          need: is("required", ts.SyntaxKind.FalseKeyword) ? "?" : property(field, "defaultValue") ? "=" : "!",
          // What is not written out as harmless may not be.
          unique: !!property(field, "unique") && !is("unique", ts.SyntaxKind.FalseKeyword),
          input: !property(field, "input") || is("input", ts.SyntaxKind.TrueKeyword),
        },
      ],
    ];
  });
}
function typeOf(e: ts.Expression | undefined): string | undefined {
  const x = e && skipOuter(e);
  if (!x) return undefined;
  if (ts.isStringLiteralLike(x)) return x.text === "date" ? "number" : /^(string|number|boolean|string\[\]|number\[\])$/.test(x.text) ? x.text : undefined;
  if (!ts.isArrayLiteralExpression(x) || !x.elements.length) return undefined;
  const values = x.elements.map((v) => (ts.isStringLiteralLike(v) && !v.text.includes("|") ? v.text : undefined));
  return values.includes(undefined) ? undefined : `=${values.join("|")}`;
}
