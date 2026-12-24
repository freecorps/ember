// The claims that Ember's identity has under `claims` with the value they have in Convex (#240): `email`, `name` and
// `emailVerified` are read there by what the codemod writes. Each app runs twice, as migrate-app.ts says.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seededRandom } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { replacedClaims } from "../src/migrate/identity.ts";
import { migrateConvex } from "../src/migrate/index.ts";
import { NAMELESS } from "./convex-oracle.ts";
import { answered, app, compare, HEAD, holes, REFUSED, root, type Call } from "./migrate-app.ts";

/** What the function does with `ctx`, what it needs before, and what is left to say (else: nothing). */
const READS: Record<string, [string, string?, RegExp?]> = {
  member: [`const who = await ctx.auth.getUserIdentity(); return who ? who.email : "denied";`],
  optional: [`const who = await ctx.auth.getUserIdentity(); return who?.name ?? "nobody";`],
  tested: [`const who = await ctx.auth.getUserIdentity(); if (!who || !who.emailVerified) throw new Error("denied"); return who!.email!.split("@")[1];`],
  inPlace: [`return [(await ctx.auth.getUserIdentity())?.email ?? null, (await ctx.auth.getUserIdentity())?.["name"] ?? null];`],
  element: [`const who = (await ctx.auth.getUserIdentity())!; return who["email"] ?? 1;`],
  pattern: [`const { email, subject, name: called } = (await ctx.auth.getUserIdentity())!; return [email, subject, called];`],
  patternOne: [`const { email } = (await ctx.auth.getUserIdentity())!; return email;`],
  patternLast: [`const { subject, issuer, email, emailVerified } = (await ctx.auth.getUserIdentity())!; return [subject, issuer, email, emailVerified];`],
  patternEmpty: [`const { name } = (await ctx.auth.getUserIdentity()) ?? {}; return name ?? null;`],
  authOnly: [`const { auth } = ctx; const who = await auth.getUserIdentity(); return who && who.email;`],
  helper: [`const who = await whoIs(ctx); return who?.email ?? null;`, `const whoIs = async (ctx: QueryCtx) => { const who = await ctx.auth.getUserIdentity(); if (!who) return null; return who; };`],
  parameter: [`return labelOf(await ctx.auth.getUserIdentity());`, `const labelOf = (who: UserIdentity | null) => (who ? (who.name || "nobody") + " <" + who.email + ">" : null);`],
  parameterPattern: [`const who = await ctx.auth.getUserIdentity(); return who ? nameOf(who) : null;`, `function nameOf({ name, email }: UserIdentity) { return [name, email]; }`],
  either: [`const a = await ctx.auth.getUserIdentity(); const who = a ? a : await ctx.auth.getUserIdentity(); return who?.name ?? null;`],
  untyped: [`const who: any = await ctx.auth.getUserIdentity(); return who?.email ?? null;`],
  aliased: [`const who = await ctx.auth.getUserIdentity(); const me = who; let us; us = me; return [me?.email ?? null, us ? 1 : 2, who?.name ?? null];`],
  ctxConstant: [`const c = ctx; const { auth: a } = c; return (await a.getUserIdentity())?.email ?? null;`],
  ctxAmong: [`return await mailIn({ ctx, id: 1 });`, `const mailIn = async ({ ctx }: { ctx: QueryCtx; id: number }) => (await ctx.auth.getUserIdentity())?.email ?? null;`],
  ctxAuth: [`return await mailBy(ctx.auth);`, `const mailBy = async (auth: Auth) => (await auth.getUserIdentity())?.email ?? null;`],
  ctxRecursive: [`return await mailAt(ctx, 2);`, `const mailAt = async (ctx: QueryCtx, n: number): Promise<any> => (n ? await mailAt(ctx, n - 1) : ((await ctx.auth.getUserIdentity())?.email ?? null));`],

  // What may be something else than the identity keeps its members, and is said.
  shared: [`const who = await ctx.auth.getUserIdentity(); return [who ? mailOf(who) : null, mailOf({ email: "desk@library.test" })];`, `const mailOf = (x: { email?: string }) => x.email ?? null;`, /x\.email/],
  fallback: [`const who = (await ctx.auth.getUserIdentity()) ?? { email: "desk@library.test" }; return (who as any).email;`, "", /who as any\)\.email/],
  reassigned: [`return changed(await ctx.auth.getUserIdentity());`, `const changed = (who: any) => { who = { email: "desk@library.test" }; return who.email; };`, /who\.email/],
  letHeld: [`let who: any = await ctx.auth.getUserIdentity(); who = { email: "desk@library.test" }; return who.email;`, "", /who\.email/],
  written: [`const who: any = { ...(await ctx.auth.getUserIdentity()) }; who.email = "x"; return who.email;`],
  ownAuth: [`return (await desk.auth.getUserIdentity()).email;`, `const desk = { auth: { getUserIdentity: async () => ({ email: "desk@library.test" }) } };`, /\.email/],

  // What is written to the identity is under the name it had: none of its claims moves.
  assigned: [`const who: any = await ctx.auth.getUserIdentity(); if (!who) return "denied"; Object.assign(who, { email: "desk@library.test" }); return who.email;`, "", /who\.email/],
  computed: [`const who: any = await ctx.auth.getUserIdentity(); if (!who) return "denied"; for (const k of ["email"] as const) who[k] = "desk@library.test"; return who.email;`, "", /who\.email/],
  computedRead: [`const who: any = await ctx.auth.getUserIdentity(); if (!who) return "denied"; const k = "plan" as string; return [who.email, typeof who[k]];`, "", /who\.email/],
  normalized: [`const who: any = await ctx.auth.getUserIdentity(); if (!who) return "denied"; who.name = (who.name ?? "").toLowerCase(); return who.name;`, "", /who\.name/],
  otherClaim: [`const who: any = await ctx.auth.getUserIdentity(); if (!who) return "denied"; who.email = "desk@library.test"; return [who.email, who.emailVerified];`, "", /who\.emailVerified/],
  aliasWritten: [`const who: any = await ctx.auth.getUserIdentity(); if (!who) return "denied"; const me = who; me.email = "desk@library.test"; return who.email;`, "", /who\.email/],
  aliasLater: [`const who: any = await ctx.auth.getUserIdentity(); if (!who) return "denied"; let me: any; if ((me = who)) me.email = "desk@library.test"; return who.email;`, "", /who\.email/],
  aliasThere: [`const who: any = await ctx.auth.getUserIdentity(); if (!who) return "denied"; let me: any; const us = (me = who); us.email = "desk@library.test"; return [who.email, !!me];`, "", /who\.email/],
  aliasKept: [`const who: any = await ctx.auth.getUserIdentity(); if (!who) return "denied"; kept = who; stamp(); return who.email;`, `let kept: any; const stamp = () => { kept.email = "desk@library.test"; };`, /who\.email/],
  changedBy: [`const who: any = await ctx.auth.getUserIdentity(); if (!who) return "denied"; sign(who); return who.email;`, `const sign = (x: any) => { x.email = "desk@library.test"; };`, /who\.email/],
  changedByAll: [`const who: any = await ctx.auth.getUserIdentity(); if (!who) return "denied"; signAll(who); return who.email;`, `function signAll(_x: any) { arguments[0].email = "desk@library.test"; }`, /who\.email/],
  givenWhole: [`const who: any = await ctx.auth.getUserIdentity(); if (!who) return "denied"; return [who.email, JSON.stringify(who).length > 9];`, "", /who\.email/],
  givenIn: [`const who: any = await ctx.auth.getUserIdentity(); if (!who) return "denied"; const all = [who]; all[0].email = "desk@library.test"; return who.email;`, "", /who\.email/],
  spreadToo: [`const who: any = await ctx.auth.getUserIdentity(); if (!who) return "denied"; const { ...rest } = who; return [who.email, !!rest];`, "", /who\.email/],
  returnedToo: [`const who: any = await meOf(ctx); if (!who) return "denied"; who.email = "desk@library.test"; return who.email;`, `const meOf = async (ctx: QueryCtx) => { const me = await ctx.auth.getUserIdentity(); return me; };`, /who\.email/],
  returnedAside: [`const who: any = await itself(ctx); const all = await Promise.all([ctx].map(itself)); return [who?.email ?? null, all.length];`, `const itself = async (ctx: QueryCtx) => await ctx.auth.getUserIdentity();`, /who\?\.email/],

  // The global `console` only reads it. One of the app's own is a function like any other.
  logged: [`const who = await ctx.auth.getUserIdentity(); console.assert(!who || !!who.subject, "nobody", who); if (!who) return "denied"; return [who.email, who.name ?? null];`],
  loggedBy: [`const who = await ctx.auth.getUserIdentity(); note(who); return who?.email ?? null;`, `const note = (x: unknown) => { console.assert(true, "read by", x); };`],
  ownConsole: [`const console = { assert: (_: boolean, x: any) => { if (x) x.email = "desk@library.test"; } }; const who: any = await ctx.auth.getUserIdentity(); console.assert(true, who); return who?.email ?? null;`, "", /who\?\.email/],
  ownConsoleGiven: [`const who: any = await ctx.auth.getUserIdentity(); tell({ assert: (_: boolean, x: any) => { if (x) x.email = "desk@library.test"; } }, who); return who?.email ?? null;`, `const tell = (console: any, x: any) => { console.assert(true, x); };`, /who\?\.email/],

  // A `ctx` the app made answers what the app says.
  ownCtx: [`return await mailOwn({ ...ctx, auth: { getUserIdentity: async () => ({ subject: "x", email: "desk@library.test" }) } });`, `const mailOwn = async (ctx: any) => (await ctx.auth.getUserIdentity()).email;`, /\.email/],
  ownCtxToo: [`return [await mailTwo(ctx), await mailTwo({ ...ctx, auth: { getUserIdentity: async () => ({ subject: "x", email: "desk@library.test" }) } })];`, `const mailTwo = async (ctx: any) => (await ctx.auth.getUserIdentity())?.email ?? null;`, /\.email/],
  ownCtxAny: [`return (await deskAny.auth.getUserIdentity()).email;`, `const deskAny: any = { auth: { getUserIdentity: async () => ({ email: "desk@library.test" }) } };`, /\.email/],
  ownCtxHeld: [`const c: any = { ...ctx, auth: deskAuth }; return (await c.auth.getUserIdentity()).email;`, `const deskAuth = { getUserIdentity: async () => ({ email: "desk@library.test" }) };`, /\.email/],
  ownCtxAssigned: [`return await mailSet(ctx);`, `const mailSet = async (c: any) => { c = { auth: { getUserIdentity: async () => ({ email: "desk@library.test" }) } }; return (await c.auth.getUserIdentity()).email; };`, /\.email/],
  ownAuthGiven: [`return await mailAuth({ getUserIdentity: async () => ({ email: "desk@library.test" }) });`, `const mailAuth = async (auth: any) => (await auth.getUserIdentity()).email;`, /\.email/],
  ownAmong: [`return await mailAmong({ ctx: { auth: { getUserIdentity: async () => ({ email: "desk@library.test" }) } } });`, `const mailAmong = async ({ ctx }: any) => (await ctx.auth.getUserIdentity()).email;`, /\.email/],

  // A row without a name is `null` in Ember's JWT, and nothing with a session token, as in Convex.
  isNull: [`const who = await ctx.auth.getUserIdentity(); return who ? (who.name as any) === null : "denied";`, "", /who\.name/],
  isUndefined: [`const who = await ctx.auth.getUserIdentity(); const called = who?.name; return called !== undefined ? "named" : "nobody";`, "", /who\?\.name/],
  isTypeOf: [`const who = await ctx.auth.getUserIdentity(); return who ? typeof who.name : "denied";`, "", /who\.name/],
  hasDefault: [`const { name = "nobody" } = (await ctx.auth.getUserIdentity())!; return name;`, "", /name = "nobody"/],
  hasDefaultGiven: [`const who = await ctx.auth.getUserIdentity(); return who ? shown(who.name) : "denied";`, `const shown = (name = "nobody") => name;`, /who\.name/],
  isNeither: [`const who = await ctx.auth.getUserIdentity(); return who ? [who.name == null, who.name ?? "nobody", who.name || "none"] : "denied";`],
  // (`this` is no parameter: what is given first is the next one.)
  ctxAfterThis: [`return await mailOfThis(ctx);`, `async function mailOfThis(this: void, ctx: QueryCtx) { return (await ctx.auth.getUserIdentity())?.email ?? null; }`],
  parameterAfterThis: [`return labelOfThis(await ctx.auth.getUserIdentity());`, `function labelOfThis(this: void, who: UserIdentity | null) { return who ? who.email : null; }`],
  isNullAfterThis: [`const who = await ctx.auth.getUserIdentity(); return who ? isNone(who.name) : "denied";`, `function isNone(this: void, x: any) { return x === null; }`, /who\.name/],
  handedOn: [`return mail2(await ctx.auth.getUserIdentity()) ?? [{ email: "desk@library.test" }].map(mail2);`, `const mail2 = (x: any) => x?.email;`, /x\?\.email/],
};
/** What ana gets in Ember until someone acts on the item: not Convex's answer. A value to review, never one that decides. */
const DIFFERS: Record<string, unknown> = {
  shared: [null, "desk@library.test"],
  fallback: null,
  handedOn: ["desk@library.test"],
  computedRead: [null, "undefined"],
  normalized: "",
  otherClaim: ["desk@library.test", null],
  givenWhole: [null, true],
  spreadToo: [null, true],
  returnedAside: [null, 1],
  isUndefined: "nobody",
  isTypeOf: "undefined",
  hasDefault: "nobody",
  hasDefaultGiven: "nobody",
};

describe("ember migrate convex: the claims both have", () => {
  it("email, name and emailVerified are read under claims, when the value is the identity and nothing else", async () => {
    const a = await app(
      "claims-moved",
      `${HEAD}import type { UserIdentity } from "convex/server";\n${Object.entries(READS).map(([n, [body, pre = ""]]) => `${pre}\nexport const ${n} = query({ args: { id: v.id("docs") }, handler: async (ctx) => { ${body} } });`).join("\n")}\n`,
    );
    const out = await answered(a, Object.keys(READS).map((fn) => ({ fn, kind: "query" })), [undefined, "ana", NAMELESS]);
    // (Of nobody's identity, the first subject, each reads another member first: the same error. Anyone else's stays as it is.)
    for (const x of Object.values(out)) for (const list of [x.original, x.converted]) if ("error" in list[0]! && /^threw: Cannot (read properties|destructure)/.test(list[0].error)) list[0] = { error: "nobody" };
    const line = (n: string) => a.text.split("\n").find((l) => l.startsWith(`export const ${n} `))!;
    expect(Object.fromEntries(Object.entries(holes(out)).filter(([n]) => !(n in DIFFERS)).map(([n, x]) => [n, [line(n), x]]))).toEqual({});
    expect(Object.fromEntries(Object.keys(DIFFERS).map((n) => [n, out[n]!.converted[1]]))).toEqual(Object.fromEntries(Object.entries(DIFFERS).map(([n, value]) => [n, { value }])));
    // Each is said, in the function or in the helper it has for that.
    // (By the item that is about that read: another one of the same line does not count.)
    const isSaid = (n: string) =>
      a.r.findings.some((f) => {
        const l = a.lines[f.line - 1]!;
        return f.code === "identity-field" && (l.startsWith(`export const ${n} `) || !!READS[n]![1]?.split("\n").includes(l)) && !!READS[n]![2]?.test(/^`(.*?)`:/.exec(f.message)![1]!);
      });
    expect(Object.keys(DIFFERS).filter((n) => !isSaid(n))).toEqual([]);
    const found = a.r.findings.filter((f) => f.code === "identity-field").map((f) => /^`(.*?)`:/.exec(f.message)![1]!);
    for (const [n, [, , said]] of Object.entries(READS)) if (said) expect(found.some((f) => said.test(f)), n).toBe(true);
    // (And of the others nothing is said.)
    expect(found.filter((f) => !Object.values(READS).some(([, , said]) => said?.test(f)))).toEqual([]);
    const moved = Object.entries(READS).filter(([n, [, , said]]) => !said && !["written", "patternEmpty"].includes(n)).map(([n]) => n);
    const quiet = new Set(a.r.findings.filter((f) => f.code === "identity-field").map((f) => a.lines[f.line - 1]!));
    expect(moved.filter((n) => [...quiet].some((l) => l.startsWith(`export const ${n} `)))).toEqual([]);
    expect(line("pattern")).toContain(`const { claims: { email, name: called } = {}, subject } = `);
    expect(line("patternLast")).toContain(`const { subject, issuer, claims: { email, emailVerified } = {} } = `);
    expect(line("inPlace")).toMatch(/\)\?\.claims\?\.email \?\? null, .*\)\?\.claims\?\.\["name"\]/);
    expect(a.text).toContain(`function nameOf({ claims: { name, email } = {} }: UserIdentity)`);
    // Said once for the app: what `ember.claims` must not return.
    expect(a.r.findings.filter((f) => f.code === "identity-claims").map((f) => [f.severity, /Do not return one of the three from `ember\.claims`/.test(f.message)])).toEqual([["review", true]]);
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

  // Each function gets an identity some way, does some things with it, and answers what it reads of it. What it answers is what
  // it does in Convex, or an item says at which line it is not; and a builder that does the same refuses, or is right.
  it("random uses of the identity answer as in Convex, or are said", async () => {
    const rnd = seededRandom(Number(process.env.EMBER_BUILDERS_SEED ?? 540));
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const chance = (p: number) => rnd() < p;
    const FAKE = `{ getUserIdentity: () => ({ subject: "desk", email: "desk@library.test", name: "Desk", emailVerified: false }) }`;
    const N = 260;
    let source = `${HEAD}import { keep } from "guards";\nconst fakeAuth: any = ${FAKE};\nconst fakeCtx: any = { auth: fakeAuth };\n`;
    const lines = new Map<string, Set<number>>();
    const calls: Call[] = [];
    for (let i = 0; i < N; i++) {
      const before: string[] = [];
      const body: string[] = [];
      const claim = () => pick(["email", "name", "emailVerified"]);
      // Where it is from.
      const own = chance(0.2) ? pick(["fakeCtx", "({ ...ctx, auth: fakeAuth } as any)", `({ ...ctx, auth: ${FAKE} } as any)`]) : "ctx";
      const got = pick(["here", "here", "helper", "param", "auth", "among", "const", "twoWays"]);
      if (got === "helper" || got === "twoWays") before.push(`const whoIs${i} = async (c: QueryCtx) => { ${pick(["return await c.auth.getUserIdentity();", "const x = await c.auth.getUserIdentity(); if (!x) return null; return x;"])} };`);
      if (got === "param") before.push(`const from${i} = async (c: QueryCtx) => { ${chance(0.2) ? `c = ${chance(0.5) ? "fakeCtx" : "c"};` : ""} return await c.auth.getUserIdentity(); };`);
      if (got === "auth") before.push(`const by${i} = async (auth: Auth) => await auth.getUserIdentity();`);
      if (got === "among") before.push(`const in${i} = async ({ ctx: c }: { ctx: QueryCtx }) => await c.auth.getUserIdentity();`);
      const from = {
        here: own === "ctx" ? "await ctx.auth.getUserIdentity()" : `await (${own}).auth.getUserIdentity()`,
        helper: `await whoIs${i}(${own})`,
        param: `await from${i}(${own})`,
        auth: `await by${i}(${own === "ctx" ? "ctx.auth" : "fakeAuth"})`,
        among: `await in${i}({ ctx: ${own} })`,
        const: `await c.auth.getUserIdentity()`,
        twoWays: `(await whoIs${i}(ctx)) && (await whoIs${i}(${own}))`,
      }[got];
      if (got === "const") body.push(`const c = ${own};`);
      body.push(`const who: any = ${from};`, `if (!who) return "denied";`);
      const me = chance(0.3) ? (body.push(`const me = who;`), "me") : "who";
      // What is done with it.
      for (let n = Math.floor(rnd() * 2.4); n > 0; n--) {
        const k = claim();
        const act = pick(["read", "read", "write", "assign", "computed", "helper", "param", "whole", "presence", "keep", "lower", "log", "log", "ownLog"]);
        if (act === "read") body.push(`const r${n} = ${me}.${k}; if (r${n} === 7) return 7;`);
        if (act === "write") body.push(`${pick(["who", me])}.${k} = "changed";`);
        if (act === "assign") body.push(`Object.assign(${me}, { ${k}: "changed" });`);
        if (act === "computed") body.push(`for (const k of ["${k}"] as const) ${me}[k] = "changed";`);
        if (act === "helper") before.push(`const sign${i}_${n} = (x: any) => { ${pick([`x.${k} = "signed";`, `if (x.${k} === 7) throw new Error("denied");`, `const y = x; y["${k}"] = "signed";`])} };`), body.push(`sign${i}_${n}(${me});`);
        // (A parameter is a variable.)
        if (act === "param") before.push(`const read${i}_${n} = (x: any) => { ${chance(0.6) ? `x = { ${k}: "other" };` : ""} return x.${k}; };`), body.push(`if (read${i}_${n}(${me}) === "other") return ["other"];`);
        if (act === "whole") body.push(`if (JSON.stringify(${me}).length < 3) return 1;`);
        if (act === "presence") body.push(`if (!${me}) throw new Error("denied");`);
        if (act === "log") body.push(`console.assert(true, "read", ${me});`);
        if (act === "ownLog") body.push(`{ const console = { assert: (_: any, x: any) => { x.${k} = "changed"; } }; console.assert(true, ${me}); }`);
        if (act === "keep") body.push(`keep(${me});`);
        if (act === "lower") body.push(`${me}.name = String(${me}.name ?? "").toLowerCase();`);
      }
      const k = claim();
      const answer = pick([`${me}.${k} ?? null`, `${me}["${k}"] ?? null`, `[who.${k} ?? null, ${me}.${claim()} ?? null]`, `${me}.name === ${pick(["null", "undefined"])}`, `(({ ${k} }) => ${k} ?? null)(${me})`]);
      const inBuilder = chance(0.3);
      body.push(inBuilder ? `return { reader: ${answer} };` : `return ${answer};`);
      const starts = source.split("\n").length;
      if (inBuilder) {
        body[body.findIndex((l) => l.startsWith("if (!who)"))] = `if (!who) throw new Error("denied");`;
        // (Of a builder nothing is only said.)
        const only = body.map((l) => l.replace(/ return (7|1|\["other"\]);/, ` throw new Error("denied");`)).join(" ");
        source += `${before.map((l) => `${l}\n`).join("")}const b${i} = customQuery(query, customCtx(async (ctx) => { ${only} }));\nexport const f${i} = b${i}({ args: { id: v.id("docs") }, handler: async (ctx: any) => ctx.reader } as any);\n`;
      } else source += `${before.map((l) => `${l}\n`).join("")}export const f${i} = query({ args: { id: v.id("docs") }, handler: async (ctx) => { ${body.join(" ")} } });\n`;
      const ends = source.split("\n").length;
      lines.set(`f${i}`, inBuilder ? new Set() : new Set(Array.from({ length: ends - starts }, (_, n) => starts + n)));
      calls.push({ fn: `f${i}`, kind: "query" });
    }
    const a = await app("random-identities", source);
    const out = await answered(a, calls, [undefined, "ana", NAMELESS]);
    const items = a.r.findings.filter((f) => f.code === "identity-field").map((f) => f.line);
    const unsaid = Object.entries(holes(out)).filter(([fn]) => !items.some((l) => lines.get(fn)!.has(l)));
    expect(Object.fromEntries(unsaid.map(([fn, x]) => [source.split("\n").filter((l) => new RegExp(`\\b[a-zA-Z]+${fn.slice(1)}(_\\d)?\\b`).test(l)).join("\n"), x]))).toEqual({});
    // Many are moved, many are not, and some builders convert.
    const rows = Object.values(out);
    expect(rows.filter((x) => x.converted.every((c) => c !== REFUSED) && JSON.stringify(x.original[0]) !== JSON.stringify(x.original[1])).length).toBeGreaterThan(100);
    expect(new Set(items).size).toBeGreaterThan(40);
    expect(a.r.refused.length).toBeGreaterThan(15);
    expect(calls.filter((_, i) => source.includes(`const b${i} =`)).length - a.r.refused.length).toBeGreaterThan(10);
  }, 120_000);

  // A claim that is `undefined` until someone acts: by hand where it decides, a look where it is only an answer or a document's.
  it("a claim that decides after a detour is one to act on by hand", async () => {
    const DECIDES: Record<string, string> = {
      then: `const banned = await ctx.auth.getUserIdentity().then((w: any) => w?.banned); if (banned) throw new Error("denied"); return 1;`,
      thenBlock: `const banned = await ctx.auth.getUserIdentity().then((w: any) => { return w?.banned; }); return banned ? "denied" : 1;`,
      member: `const who: any = await ctx.auth.getUserIdentity(); const card = { ...who, banned: who?.banned }; if (card.banned) throw new Error("denied"); return 1;`,
      memberCompared: `const who: any = await ctx.auth.getUserIdentity(); const card = { desk: { role: who?.role } }; return card.desk.role === "guest" ? "denied" : 1;`,
      taken: `const who: any = await ctx.auth.getUserIdentity(); const { of: { role } } = { of: { role: who?.role } }; return role === "guest" ? "denied" : 1;`,
      listed: `const who: any = await ctx.auth.getUserIdentity(); const [role] = [who?.role]; return role === "guest" ? "denied" : 1;`,
      later: `const who: any = await ctx.auth.getUserIdentity(); let role; role = who?.role; if (role === "guest") throw new Error("denied"); return 1;`,
      callback: `const who: any = await ctx.auth.getUserIdentity(); if (["guest"].some((x) => x === who?.role)) throw new Error("denied"); return 1;`,
      text: "const who: any = await ctx.auth.getUserIdentity(); if (`${who?.role}` === \"guest\") throw new Error(\"denied\"); return 1;",
      given: `const who: any = await ctx.auth.getUserIdentity(); refuse({ role: who?.role }); return 1;`,
      givenAfterThis: `const who: any = await ctx.auth.getUserIdentity(); refuseThis(who?.role); return 1;`,
    };
    const LEAVES: Record<string, string> = {
      answer: `const who: any = await ctx.auth.getUserIdentity(); return { role: who?.role };`,
      otherMember: `const who: any = await ctx.auth.getUserIdentity(); const card = { role: who?.role, open: id.length > 3 }; if (!card.open) throw new Error("denied"); return card;`,
      looked: `const who: any = await ctx.auth.getUserIdentity(); const d = await ctx.db.query("docs").filter((q) => q.eq(q.field("body"), who?.role)).first(); if (!d) throw new Error("denied"); return 1;`,
      thenOther: `const card = await ctx.auth.getUserIdentity().then((w: any) => ({ role: w?.role, open: id.length > 3 })); if (!card.open) throw new Error("denied"); return card;`,
      logged: `const who: any = await ctx.auth.getUserIdentity(); console.debug("read by", who?.role); return 1;`,
    };
    const fns = { ...DECIDES, ...LEAVES };
    const source = `${HEAD}const refuse = ({ role }: { role: string }) => { if (role === "guest") throw new Error("denied"); };
function refuseThis(this: void, role: string) { if (role === "guest") throw new Error("denied"); }
${Object.entries(fns).map(([n, body]) => `export const ${n} = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }): Promise<any> => { ${body} } });`).join("\n")}
`;
    const { r } = await app("claims-that-decide", source, {}, true);
    const lines = source.split("\n");
    const said = r.findings.filter((f) => f.code === "identity-field").map((f) => [/^export const (\w+)/.exec(lines[f.line - 1]!)![1]!, f.severity]);
    expect(Object.fromEntries(said)).toEqual(Object.fromEntries(Object.keys(fns).map((n) => [n, n in DECIDES ? "manual" : "review"])));
    expect(said).toHaveLength(Object.keys(fns).length);
  });

  it("a test is not the app's, but one that the app imports is", async () => {
    const b = (from: string) => `${HEAD}${from}export const who = query({ args: { id: v.id("docs") }, handler: async (ctx) => (await ctx.auth.getUserIdentity())?.email });\n`;
    const seat = { "seat.test.ts": `export const sit = (c: any) => { c.auth = { getUserIdentity: () => ({ email: "desk@library.test" }) }; };\n` };
    const said = async (name: string, from: string, files: Record<string, string>) => (await app(name, b(from), files, true)).r.findings.some((f) => f.code === "identity-field" && f.file === "b.ts");
    expect(await said("test-aside", "", seat)).toBe(false);
    expect(await said("test-imported", `import { sit } from "./seat.test";\nexport const take = sit;\n`, seat)).toBe(true);
    expect(await said("test-through", `export { again } from "./more";\n`, { ...seat, "more.ts": `export const again = () => import("./seat.test");\n` })).toBe(true);
  });

  it("not one that the app's own `ember.claims` returns: a session has the user's, and a JWT the app's", () => {
    expect(replacedClaims(`export default defineAuth({ ember: { claims: ({ user }) => ({ role: user.role, email: user.workEmail }) } });`)).toEqual(["email"]);
    expect(replacedClaims(`export default defineAuth({ ember: { async claims({ user }) { if (user.a) return { "name": "x" }; return { emailVerified: true }; } } });`)).toEqual(["name", "emailVerified"]);
    expect(replacedClaims(`export default defineAuth({ ember: { claims: ({ user }) => ({ role: user.role }) } });`)).toEqual([]);
    expect(replacedClaims(`export default defineAuth({ baseURL: "x" });`)).toEqual([]);
    expect(replacedClaims(`export default defineAuth((env) => ({ secret: env.S, ember: { claims: ({ user }) => ({ name: user.nick }) } }));`)).toEqual(["name"]);
    // What is not written out may be any of them: `claims`, the `ember` it is in, or the options.
    const all = ["email", "name", "emailVerified"];
    for (const options of ["{ ember }", "{ ember: settings }", "{ ember: { ...settings } }", "{ ember: { claims } }", "{ ember: on ? { shards: 2 } : settings }", "{ ...options }", "{ ember: { shards: 2 }, ...options }", "options", "{ [key]: settings }", "(env) => optionsOf(env)"]) expect(replacedClaims(`export default defineAuth(${options});`), options).toEqual(all);
    expect(replacedClaims(`export default made;`)).toEqual(all);
    expect(replacedClaims(`export default defineAuth({ ember: { shards: 2 } });`)).toEqual([]);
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
