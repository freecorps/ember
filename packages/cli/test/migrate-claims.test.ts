// The claims that Ember's identity has under `claims` with the value they have in Convex (#240): `email`, `name` and
// `emailVerified` are read there by what the codemod writes. Each app runs twice, as migrate-app.ts says.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { replacedClaims } from "../src/migrate/identity.ts";
import { migrateConvex } from "../src/migrate/index.ts";
import { answered, app, compare, HEAD, holes, root } from "./migrate-app.ts";

/** What the function does with `ctx`, what it needs before, and what is left to say (else: nothing). */
const READS: Record<string, [string, string?, RegExp?]> = {
  member: [`const who = await ctx.auth.getUserIdentity(); return who ? who.email : "denied";`],
  optional: [`const who = await ctx.auth.getUserIdentity(); return who?.name ?? "nobody";`],
  tested: [`const who = await ctx.auth.getUserIdentity(); if (!who || !who.emailVerified) throw new Error("denied"); return who!.email!.split("@")[1];`],
  inPlace: [`return [(await ctx.auth.getUserIdentity())?.email ?? null, (await ctx.auth.getUserIdentity())?.["name"] ?? null];`],
  element: [`const who = (await ctx.auth.getUserIdentity())!; return who["email"] ?? 1;`],
  pattern: [`const { email, subject, name: called } = (await ctx.auth.getUserIdentity())!; return [email, subject, called];`],
  patternOne: [`const { email } = (await ctx.auth.getUserIdentity())!; return email;`],
  patternLast: [`const { subject, issuer, email = "none", emailVerified } = (await ctx.auth.getUserIdentity())!; return [subject, issuer, email, emailVerified];`],
  patternEmpty: [`const { name } = (await ctx.auth.getUserIdentity()) ?? {}; return name ?? null;`],
  authOnly: [`const { auth } = ctx; const who = await auth.getUserIdentity(); return who && who.email;`],
  helper: [`const who = await whoIs(ctx); return who?.email ?? null;`, `const whoIs = async (ctx: QueryCtx) => { const who = await ctx.auth.getUserIdentity(); if (!who) return null; return who; };`],
  parameter: [`return labelOf(await ctx.auth.getUserIdentity());`, `const labelOf = (who: UserIdentity | null) => (who ? who.name + " <" + who.email + ">" : null);`],
  parameterPattern: [`const who = await ctx.auth.getUserIdentity(); return who ? nameOf(who) : null;`, `function nameOf({ name, email }: UserIdentity) { return [name, email]; }`],
  either: [`const a = await ctx.auth.getUserIdentity(); const who = a ? a : await ctx.auth.getUserIdentity(); return who?.name ?? null;`],
  untyped: [`const who: any = await ctx.auth.getUserIdentity(); return who?.email ?? null;`],

  // What may be something else than the identity keeps its members, and is said.
  shared: [`const who = await ctx.auth.getUserIdentity(); return [who ? mailOf(who) : null, mailOf({ email: "desk@library.test" })];`, `const mailOf = (x: { email?: string }) => x.email ?? null;`, /x\.email/],
  fallback: [`const who = (await ctx.auth.getUserIdentity()) ?? { email: "desk@library.test" }; return (who as any).email;`, "", /who as any\)\.email/],
  reassigned: [`return changed(await ctx.auth.getUserIdentity());`, `const changed = (who: any) => { who = { email: "desk@library.test" }; return who.email; };`, /who\.email/],
  letHeld: [`let who: any = await ctx.auth.getUserIdentity(); who = { email: "desk@library.test" }; return who.email;`, "", /who\.email/],
  written: [`const who: any = { ...(await ctx.auth.getUserIdentity()) }; who.email = "x"; return who.email;`],
  ownAuth: [`return (await desk.auth.getUserIdentity()).email;`, `const desk = { auth: { getUserIdentity: async () => ({ email: "desk@library.test" }) } };`, /\.email/],
  handedOn: [`return mail2(await ctx.auth.getUserIdentity()) ?? [{ email: "desk@library.test" }].map(mail2);`, `const mail2 = (x: any) => x?.email;`, /x\?\.email/],
};
/** Its answer in Ember is not Convex's until someone acts on the item: a value to review, never one that decides. */
const DIFFERS = new Set(["shared", "fallback", "handedOn"]);

describe("ember migrate convex: the claims both have", () => {
  it("email, name and emailVerified are read under claims, when the value is the identity and nothing else", async () => {
    const a = await app(
      "claims-moved",
      `${HEAD}import type { UserIdentity } from "convex/server";\n${Object.entries(READS).map(([n, [body, pre = ""]]) => `${pre}\nexport const ${n} = query({ args: { id: v.id("docs") }, handler: async (ctx) => { ${body} } });`).join("\n")}\n`,
    );
    const out = await answered(a, Object.keys(READS).map((fn) => ({ fn, kind: "query" })));
    // (Of nobody's identity each reads another member first: the same error.)
    for (const x of Object.values(out)) for (const list of [x.original, x.converted]) list.forEach((o, i) => void ("error" in o && /^threw: Cannot (read properties|destructure)/.test(o.error) && (list[i] = { error: "nobody" })));
    const line = (n: string) => a.text.split("\n").find((l) => l.startsWith(`export const ${n} `))!;
    expect(Object.fromEntries(Object.entries(holes(out)).filter(([n]) => !DIFFERS.has(n)).map(([n, x]) => [n, [line(n), x]]))).toEqual({});
    const found = a.r.findings.filter((f) => f.code === "identity-field").map((f) => /^`(.*?)`:/.exec(f.message)![1]!);
    for (const [n, [, , said]] of Object.entries(READS)) if (said) expect(found.some((f) => said.test(f)), n).toBe(true);
    expect(found).toHaveLength(Object.values(READS).filter(([, , said]) => said).length);
    expect(line("pattern")).toContain(`const { claims: { email, name: called } = {}, subject } = `);
    expect(line("patternLast")).toContain(`const { subject, issuer, claims: { email = "none", emailVerified } = {} } = `);
    expect(line("inPlace")).toMatch(/\)\?\.claims\?\.email \?\? null, .*\)\?\.claims\?\.\["name"\]/);
    expect(a.text).toContain(`function nameOf({ claims: { name, email } = {} }: UserIdentity)`);
  }, 60_000);

  it("a builder's check on one of them converts", async () => {
    const a = await app(
      "claims-builder",
      `${HEAD}export const verified = customQuery(query, customCtx(async (ctx) => { const who = await ctx.auth.getUserIdentity(); if (!who || !who.emailVerified) throw new Error("denied"); return { reader: who.email }; }));
export const one = verified({ args: { id: v.id("docs") }, handler: async (ctx: any) => ctx.reader });
export const others = customQuery(query, customCtx(async (ctx) => { const who = await ctx.auth.getUserIdentity(); if (!who || who.name !== "Ana") throw new Error("denied"); return {}; }));
export const two = others({ args: { id: v.id("docs") }, handler: async () => "secret" });
`,
    );
    const out = await compare(a, [{ fn: "one", kind: "query" }, { fn: "two", kind: "query" }]);
    expect(holes(out)).toEqual({});
    expect([out.one!.converted, out.two!.converted]).toEqual([[{ error: "denied" }, { value: "ana@library.test" }], [{ error: "denied" }, { value: "secret" }]]);
    expect(a.r.refused).toEqual([]);
  }, 60_000);

  it("not one that the app's own `ember.claims` returns: a session has the user's, and a JWT the app's", () => {
    expect(replacedClaims(`export default defineAuth({ ember: { claims: ({ user }) => ({ role: user.role, email: user.workEmail }) } });`)).toEqual(["email"]);
    expect(replacedClaims(`export default defineAuth({ ember: { async claims({ user }) { if (user.a) return { "name": "x" }; return { emailVerified: true }; } } });`)).toEqual(["name", "emailVerified"]);
    expect(replacedClaims(`export default defineAuth({ ember: { claims: ({ user }) => ({ role: user.role }) } });`)).toEqual([]);
    expect(replacedClaims(`export default defineAuth({ baseURL: "x" });`)).toEqual([]);
    // What is not written out may be any of them.
    for (const claims of ["({ user }) => ({ ...user })", "claimsOf", "({ user }) => pick(user)", "() => ({ [key]: 1 })"]) expect(replacedClaims(`export default defineAuth({ ember: { claims: ${claims} } });`), claims).toEqual(["email", "name", "emailVerified"]);

    const dir = join(root, "claims-replaced");
    for (const d of ["convex", "ember"]) mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, "convex/m.ts"), `import { query } from "./_generated/server";\nexport const who = query({ args: {}, handler: async (ctx) => { const who = await ctx.auth.getUserIdentity(); if (!who?.email) throw new Error("denied"); return who.name; } });\n`);
    writeFileSync(join(dir, "ember/auth.config.ts"), `export default defineAuth({ ember: { claims: ({ user }) => ({ email: user.workEmail }) } });\n`);
    const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember"), dryRun: true });
    expect(r.outputs["m.ts"]).toContain("!who?.email");
    expect(r.outputs["m.ts"]).toContain("return who.claims?.name;");
    expect(r.findings.filter((f) => f.code === "identity-field").map((f) => [f.severity, f.message.slice(0, 12)])).toEqual([["manual", "`who?.email`"]]);
  });
});
