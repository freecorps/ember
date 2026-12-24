// `ClaimsOf<typeof authConfig>` (docs/design/dx.md §3.7): what codegen prints in `_generated/claims.d.ts`. Checked by
// `tsc -b`, never run.
import type { BetterAuthPlugin } from "better-auth";
import { organization } from "better-auth/plugins";
import { defineAuth, todo, type ClaimsOf, type SessionClaims } from "../src/index.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};
type Session = { sid: string; email: string; name: string; emailVerified: boolean };

// Better Auth's claims, always there.
const plain = defineAuth({ emailAndPassword: { enabled: true } });
assert<Equal<ClaimsOf<typeof plain>, Session>>();

// The organization plugin adds the active organization; `ember.claims` adds its own, optional (a JWT from before a deploy lacks a new one).
const full = defineAuth({
  plugins: [organization()],
  ember: { claims: (s) => ({ role: (s.user.role === "admin" ? "admin" : "member") as "admin" | "member", plan: 1 }) },
});
type Full = ClaimsOf<typeof full>;
assert<Equal<Full["org"], string | undefined>>();
assert<Equal<Full["role"], "admin" | "member" | undefined>>();
assert<Equal<keyof Full, "sid" | "email" | "name" | "emailVerified" | "org" | "role" | "plan">>();
assert<Equal<Full["plan"], number | undefined>>();
assert<Equal<Full["email"], string>>();

// The function form and an async `ember.claims`.
const factory = defineAuth(() => ({ ember: { claims: async () => ({ tenant: "t" as string }) } }));
assert<Equal<keyof ClaimsOf<typeof factory>, "sid" | "email" | "name" | "emailVerified" | "tenant">>();
assert<Equal<ClaimsOf<typeof factory>["tenant"], string | undefined>>();

// Options still missing (`todo()`, a `never`): the claims are those of what is there.
const missing = defineAuth({ ember: { claims: todo("ember.claims") } });
assert<Equal<ClaimsOf<typeof missing>, Session>>();
const missingInside = defineAuth({ ember: { claims: () => { todo("ember.claims"); } } });
assert<Equal<ClaimsOf<typeof missingInside>, Session>>();
const missingAsync = defineAuth({ ember: { claims: async () => { todo("ember.claims"); } } });
assert<Equal<ClaimsOf<typeof missingAsync>, Session>>();
const missingFactory = defineAuth(() => ({ plugins: [organization(), todo("a plugin", "plugin")], ember: { claims: todo("ember.claims") } }));
assert<Equal<keyof ClaimsOf<typeof missingFactory>, keyof Session | "org">>();
const missingBlock = defineAuth({ emailAndPassword: todo("emailAndPassword"), ember: todo("ember") });
assert<Equal<ClaimsOf<typeof missingBlock>, Session>>();

// Something that is not a defineAuth value: the session claims.
assert<Equal<ClaimsOf<{ emailAndPassword: { enabled: true } }>, SessionClaims>>();

// A plugin list that is not a literal tuple: the organization plugin is still seen (by its id, or because a widened
// plugin's id says nothing), so `org` stays a claim.
const orgPlugins = [organization()];
const fromVariable = defineAuth({ plugins: orgPlugins });
assert<Equal<ClaimsOf<typeof fromVariable>["org"], string | undefined>>();
const widened: BetterAuthPlugin[] = [organization() as unknown as BetterAuthPlugin];
const fromWidened = defineAuth({ plugins: widened });
assert<Equal<keyof ClaimsOf<typeof fromWidened>, keyof Session | "org">>();
// Plugins whose ids are known and none is the organization one: no `org`.
const noOrg = defineAuth({ plugins: [{ id: "custom" as const }] });
assert<Equal<keyof ClaimsOf<typeof noOrg>, keyof Session>>();

// A custom claim reusing a built-in name replaces it in the JWT (spread last): the name is typed as either value,
// never as an impossible intersection.
const overriding = defineAuth({ plugins: [organization()], ember: { claims: () => ({ email: 123 as number, org: 7 as number, extra: true as boolean }) } });
type Over = ClaimsOf<typeof overriding>;
assert<Equal<Over["email"], string | number>>();
assert<Equal<Over["org"], string | number | undefined>>();
assert<Equal<Over["extra"], boolean | undefined>>();
assert<Equal<Over["sid"], string>>();

// `ember.claims` typed as a plain record: the built-in claims keep their types, any other name is `unknown`.
const record = defineAuth({ ember: { claims: (): Record<string, unknown> => ({}) } });
type Rec = ClaimsOf<typeof record>;
assert<Equal<Rec["sid"], string>>();
assert<Equal<Rec["anything"], unknown>>();

// Registered JWT names returned by `ember.claims` are dropped (definePayload drops them at runtime too, #217).
// So is `sid`, which Ember owns (#217 b4): the session's id stays a string.
const registered = defineAuth({ ember: { claims: () => ({ iss: "x", sub: "y", aud: "z", exp: 1, nbf: 1, iat: 1, jti: "j", sid: 2, tier: "gold" as string }) } });
assert<Equal<keyof ClaimsOf<typeof registered>, keyof Session | "tier">>();
assert<Equal<ClaimsOf<typeof registered>["tier"], string | undefined>>();
assert<Equal<ClaimsOf<typeof registered>["sid"], string>>();
