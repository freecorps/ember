// `ember migrate convex` on Better Auth (#238, the third review of #524): what else stands between an app's modules and
// Better Auth. A function around `createAuth`; what modules tell one package as they load; a module that a callback loads by
// itself; a module of actions, which Ember loads late; a harmless option whose value acts. Both apps run (auth-apps.ts).
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { both } from "./auth-apps.ts";
import { CONFIG, ROOT, snippet } from "./better-auth-app.ts";

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const ENV = { G: "g", ORIGIN: "https://a.test" };
const HEAD = 'import { createClient } from "@convex-dev/better-auth";\nimport { convex } from "@convex-dev/better-auth/plugins";\nimport { betterAuth } from "better-auth";\nimport { components } from "./_generated/api";\nexport const authComponent = createClient(components.betterAuth);\n';
const http = (register: string, before = "") => `import { httpRouter } from "convex/server";\nimport { authComponent, createAuth } from "./auth";\nconst http = httpRouter();\n${before}${register}\nexport default http;\n`;
const HTTP = http("authComponent.registerRoutes(http, createAuth);");
const LOGIN = "emailAndPassword: { enabled: true }";
const create = (options: string, name = "createAuth") => `export const ${name} = (ctx: any) => betterAuth({ database: authComponent.adapter(ctx), ${options}, plugins: [convex()] });\n`;
const hook = (body: string) => `${LOGIN}, databaseHooks: { user: { create: { before: async (user: any) => { ${body} } } } }`;
const ASKS = hook('if (!allowed(user.email)) throw new Error("no");');

let seq = 0;
const run = (files: Record<string, string>, env: Record<string, string> = ENV) =>
  both({ says: "", files: { "package.json": "{}", "convex/convex.config.ts": CONFIG, "convex/schema.ts": 'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n', "convex/http.ts": HTTP, ...files } }, env, `load${seq++}`);
/** The app is not what it was, so it is closed, with something to read. */
const closes = async (files: Record<string, string>, says: RegExp, env?: Record<string, string>) => {
  const r = (await run(files, env))!;
  expect(r.converted, r.config).toBe("closed");
  expect(r.manual.join("\n")).toMatch(says);
  return r;
};
/** The app gives Better Auth what it did, and nothing is left to do by hand. */
const carries = async (files: Record<string, string>, env?: Record<string, string>) => {
  const r = (await run(files, env))!;
  expect(r.converted, `${r.config}\n${r.manual.join("\n")}`).toEqual(r.original);
  expect(r.manual).toEqual([]);
  return r;
};

describe("a function around what makes Better Auth", () => {
  const GUARD = 'if (process.env.OPEN !== "1") throw new Error("closed");';
  const AUTH = HEAD + create(LOGIN);
  it.each<[string, Record<string, string>]>([
    ["a guard in the function given to `registerRoutes`", { "convex/auth.ts": AUTH, "convex/http.ts": http(`authComponent.registerRoutes(http, (ctx) => { ${GUARD} return createAuth(ctx); });`) }],
    ["a named wrapper given to `registerRoutes`", { "convex/auth.ts": AUTH, "convex/http.ts": http("authComponent.registerRoutes(http, guarded);", `const guarded = (ctx: any) => { ${GUARD} return createAuth(ctx); };\n`) }],
    ["`createAuth` around another", { "convex/auth.ts": `${HEAD}${create(LOGIN, "createBase")}export const createAuth = (ctx: any) => { ${GUARD} return createBase(ctx); };\n` }],
    ["the instance held first", { "convex/auth.ts": AUTH, "convex/http.ts": http(`authComponent.registerRoutes(http, (ctx) => { const auth = createAuth(ctx); ${GUARD} return auth; });`) }],
    ["in a default of a parameter", { "convex/auth.ts": AUTH, "convex/http.ts": http(`authComponent.registerRoutes(http, (ctx, _ = (() => { ${GUARD} })()) => createAuth(ctx));`) }],
    ["in what it is given", { "convex/auth.ts": AUTH, "convex/http.ts": http("authComponent.registerRoutes(http, (ctx) => createAuth(checked(ctx)));", `const checked = (ctx: any) => { ${GUARD} return ctx; };\n`) }],
  ])("%s closes", async (_, files) => {
    expect((await run(files, ENV))!.original).toEqual({ served: false });
    await closes(files, /has the instance `betterAuth\(…\)` made, or what makes it/);
    await closes(files, /has the instance `betterAuth\(…\)` made, or what makes it/, { ...ENV, OPEN: "1" });
  });
  it("one that is only the call goes, with nothing to say", async () => {
    for (const register of ["authComponent.registerRoutes(http, (ctx) => createAuth(ctx));", "authComponent.registerRoutes(http, (ctx) => { return createAuth(ctx); });", "authComponent.registerRoutes(http, function (ctx) { return createAuth(ctx as any); });"])
      await carries({ "convex/auth.ts": AUTH, "convex/http.ts": http(register) });
    await carries({ "convex/auth.ts": `${HEAD}${create(LOGIN, "createBase")}export const createAuth = (ctx: any) => createBase(ctx);\n` });
  });
});

describe("what modules tell a package as they load", () => {
  const AUTH = `import { allowed } from "acme-rules";\n${HEAD}${create(ASKS)}`;
  const tells = (x: string, from = "acme-rules") => `import { setAllow } from "${from}";\nsetAllow("${x}");\n`;
  it("two that both apps load, in an order that is by name in Ember", async () => {
    // (`./defaults` first, then `./access`: the last one wins. By name, `./access` is the first.)
    const files = { "convex/auth.ts": `import "./defaults";\nimport "./access";\n${AUTH}`, "convex/defaults.ts": tells("*"), "convex/access.ts": tells("@a.test") };
    const r = await closes(files, /2 modules that use `acme-rules`, as Better Auth's options do/);
    expect(r.original).toMatchObject({ good: true, evil: false });
    // Through a function that a callback uses, of a module of its own.
    await closes({ ...files, "convex/auth.ts": `import "./defaults";\nimport "./access";\nimport { may } from "./lib/may";\n${HEAD}${create(ASKS.replace("allowed(", "may("))}`, "convex/lib/may.ts": 'import { allowed } from "acme-rules";\nexport const may = (email: string) => allowed(email);\n' }, /2 modules that use/);
    // By two specifiers of the one package.
    await closes({ ...files, "convex/access.ts": tells("@a.test", "acme-rules/config") }, /2 modules that use/);
    await closes({ ...files, "convex/access.ts": 'export {};\nconst { setAllow } = await import("acme-rules");\nsetAllow("@a.test");\n'.replace("await import", "require") }, /2 modules that use/);
  });
  it("one does it alone: the same in both", async () => {
    await carries({ "convex/auth.ts": `import "./access";\n${AUTH}`, "convex/access.ts": tells("@a.test") });
    // The routes, and a module that only reads the package, tell it nothing.
    await carries({ "convex/auth.ts": `import "./access";\nimport { seen } from "./seen";\nexport const isSeen = () => seen;\n${AUTH}`, "convex/access.ts": tells("@a.test"), "convex/seen.ts": 'import { allowed } from "acme-rules";\nexport const seen = (x: string) => allowed(x);\n' });
  });
  it("a module that only makes a frozen literal does nothing as it loads", async () => {
    await carries({ "convex/auth.ts": `import { base } from "./_lib/base";\n${HEAD}${create("emailAndPassword: base")}`, "convex/_lib/base.ts": 'export const base = Object.freeze({ enabled: true, list: ["a"] });\n' });
    await closes({ "convex/auth.ts": `import { base } from "./_lib/base";\n${HEAD}${create("emailAndPassword: { enabled: base.enabled }")}`, "convex/_lib/base.ts": 'import { setAllow } from "acme-rules";\nexport const base = Object.freeze({ enabled: true, said: setAllow("*") });\n' }, /auth\.config\.ts/);
  });
  it("a module only Ember loads, by a subpath of the package", async () => {
    for (const [asks, told] of [["acme-rules", "acme-rules/config"], ["acme-rules/check", "acme-rules"], ["@acme/rules", "@acme/rules/config"]] as const)
      await closes({ "convex/auth.ts": AUTH.replace("acme-rules", asks), "convex/setup.ts": tells("@a.test", told) }, /In Convex it did not load with Better Auth/);
    // (Another package of the same scope is another package.)
    const other = (await run({ "convex/auth.ts": AUTH.replace("acme-rules", "@acme/rules"), "convex/setup.ts": tells("@a.test", "@acme/other") }))!;
    expect(other.converted).not.toBe("closed");
  });
  it("a client of the package, by a subpath", async () => {
    const files = { "convex/auth.ts": `import "./setup";\nimport { mailer } from "./lib/mail";\n${HEAD}${create(`${LOGIN}, emailVerification: { sendVerificationEmail: () => mailer.send() }`)}`, "convex/lib/mail.ts": 'import { Client } from "acme-mail";\nexport const mailer = new Client(process.env.ORIGIN!);\n' };
    const r = await closes({ ...files, "convex/setup.ts": 'import { configure } from "acme-mail/config";\nconfigure();\n' }, /a client that Better Auth's callbacks use/);
    expect(r.original).toMatchObject({ sends: false });
    await carries({ ...files, "convex/setup.ts": "export const setup = true;\n" });
  });
  it.each<[string, string]>([
    ["action", "export const f = action({ args: {}, handler: async () => null });"],
    ["a builder of the app's over `action`", "const authed = (d: any) => action(d);\nexport const f = authed({ args: {}, handler: async () => null });"],
    ["a builder another module has", 'import { authed } from "./_lib/authed";\nexport const f = authed({ args: {}, handler: async () => null });'],
  ])("a module whose functions are all made by %s: Ember loads it late", async (_, fn) => {
    // (Only what goes with Better Auth's options names it, so nothing of the output imports it.)
    const GONE = `import { version } from "./access";\n${AUTH.replace("=> betterAuth(", "=> { console.debug(version); return betterAuth(").replace("[convex()] });", "[convex()] }); };")}`;
    const files = (more = "") => ({ "convex/auth.ts": GONE, "convex/_lib/authed.ts": 'import { action } from "../_generated/server";\nexport const authed = (d: any) => action(d);\n', "convex/access.ts": `import { action, query } from "./_generated/server";\n${tells("@a.test")}export const version = 1;\n${fn}\n${more}` });
    expect((await closes(files(), /nothing in the converted app loads it/)).original).toMatchObject({ evil: false });
    // (With a query it is not.)
    await carries(files("export const g = query({ args: {}, handler: async () => null });\n"));
  });
});

describe("a module that a callback loads by itself", () => {
  const POLICY = { "convex/lib/policy.ts": 'export const allow = (email: string) => !email.endsWith("@evil.test");\n', "convex/policy.ts": "export const allow = (_email: string) => true;\n" };
  const auth = (body: string, before = "") => ({ "convex/auth.ts": 'export { authComponent, createAuth } from "./lib/auth";\n', "convex/lib/auth.ts": `${HEAD.replace("./_generated", "../_generated")}${before}${create(hook(body))}` });
  const USE = 'const { allow } = LOAD; if (!allow(user.email)) throw new Error("no");';
  it("is named from ember/auth.config.ts", async () => {
    for (const load of ['await import("./policy")', 'require("./policy")', 'await import("./policy.ts")']) {
      const r = await carries({ ...POLICY, ...auth(USE.replace("LOAD", load)) });
      expect(r.config).toContain('"./lib/policy');
      expect(r.original).toMatchObject({ good: true, evil: false });
    }
    // In a function that the callback calls, and in one of another module, which stays where it is.
    await carries({ ...POLICY, ...auth("await check(user);", `const check = async (user: any) => { ${USE.replace("LOAD", 'await import("./policy")')} };\n`) });
    await carries({ ...POLICY, "convex/lib/check.ts": `export const check = async (user: any) => { ${USE.replace("LOAD", 'await import("./policy")')} };\n`, ...auth("await check(user);", 'import { check } from "./check";\n') });
  });
  it("closes when it is not known, not there, or not the same", async () => {
    const text = (body: string, more: Record<string, string> = {}, before = "") => {
      const files = { ...POLICY, ...auth(body, before), ...more };
      return snippet({ "convex.config.ts": CONFIG, "http.ts": HTTP, ...Object.fromEntries(Object.entries(files).map(([f, t]) => [f.replace("convex/", ""), t])) });
    };
    for (const load of ['await import("./pol" + "icy")', "await import(`./${user.name}`)", 'await import("./gone")', 'require(user.name)', "await import(new URL(\"./policy\", import.meta.url).href)", "(require as any).cache", 'await import("convex/values") as any']) {
      const r = text(USE.replace("LOAD", load));
      expect(r.outputs["auth.config.ts"], load).toContain("todo(");
      expect(r.findings.filter((f) => f.severity === "manual").length, load).toBeGreaterThan(0);
    }
    // A module that uses Convex, one that loads such a module, and one whose answer another module changes.
    const load = USE.replace("LOAD", 'await import("./policy")');
    for (const [policy, more] of [
      ['import { api } from "../_generated/api";\nexport const allow = (_: string) => !!api;\n', {}],
      ['export const allow = async (e: string) => (await import("./deep")).deep(e);\n', { "convex/lib/deep.ts": 'import { v } from "convex/values";\nexport const deep = (_: string) => !!v;\n' }],
      ["export const shut: string[] = [];\nexport const allow = (e: string) => !shut.some((x) => e.endsWith(x));\n", { "convex/setup.ts": 'import { shut } from "./lib/policy";\nshut.push("@evil.test");\n' }],
    ] as Array<[string, Record<string, string>]>) expect(text(load, { "convex/lib/policy.ts": policy, ...more }).outputs["auth.config.ts"], policy).toContain("todo(");
  });
  it("has what it does as it loads done before, or closes", async () => {
    // (It registers a rule as it loads with Better Auth; in Ember only the callback would load it, once somebody signs up.)
    const files = { ...auth(`const { ready } = await import("./_setup"); if (ready && !allowed(user.email)) throw new Error("no");`, 'import { allowed } from "acme-rules";\nimport "./_setup";\n'), "convex/lib/_setup.ts": 'import { setAllow } from "acme-rules";\nsetAllow("@a.test");\nexport const ready = true;\n' };
    const { original, converted } = (await run(files))!;
    expect(original).toMatchObject({ good: true, evil: false });
    expect(["closed", original]).toContainEqual(converted);
  });
});

describe("a harmless option", () => {
  const AUTH = (option: string, before = "") => ({ "convex/auth.ts": `${HEAD}const login = { enabled: true, disableSignUp: false };\n${before}${create(`emailAndPassword: login, ${option}`)}` });
  it.each<[string, string, string]>([
    ["a function of the app that is given another option", "appName: named(login)", 'const named = (o: any): string => { o.disableSignUp = true; return "Notes"; };\n'],
    ["the same, deeper", "logger: { level: named(login) as any }", 'const named = (o: any): string => { o.disableSignUp = true; return "warn"; };\n'],
    ["a function of the app that changes one by itself", "appName: named()", 'const named = (): string => { login.disableSignUp = true; return "Notes"; };\n'],
    ["a write", '"appName": ((login.disableSignUp = true), "Notes")', ""],
    ["a function of a package that is given it", "logger: defu(login, {}) as any", 'import { defu } from "defu";\n'],
  ])("%s closes", async (_, option, before) => {
    await closes(AUTH(option, before), /auth\.config\.ts/);
  });
  it("that only cannot move is left out", async () => {
    const r = (await run(AUTH('logger: pino({ level: "warn" }) as any', 'import { defu as pino } from "pino";\n')))!;
    expect(r.converted).toEqual(r.original);
    expect(r.manual).toEqual([expect.stringMatching(/^`logger` was left out/)]);
  });
  const SEE = { "convex/notes.ts": 'import { query } from "./_generated/server";\nexport const all = query({ args: {}, handler: async (ctx) => await ctx.db.query("notes").collect() });\n' };
  const states = (files: Record<string, string>) => {
    const r = snippet(Object.fromEntries(Object.entries({ "convex/convex.config.ts": CONFIG, "convex/http.ts": HTTP, ...files }).map(([f, text]) => [f.replace("convex/", ""), text])));
    expect(r.outputs["auth.ts"] ?? "").not.toMatch(/login|seen/);
    return r.findings.filter((f) => f.code === "module-state").map((f) => `${f.severity} ${f.message.slice(0, 6)}`);
  };
  it.each<[string, Record<string, string>]>([["with a query", SEE], ["with none", {}]])("a constant that only the options had goes with them, and has no item, %s", (_, more) => {
    expect(states({ ...AUTH('appName: "Notes"'), ...more })).toEqual([]);
    // (What a callback writes, it writes in auth.config.ts too.)
    expect(states({ "convex/auth.ts": `${HEAD}const seen = { last: "" };\n${create(hook('if (seen.last === user.email) throw new Error("no"); seen.last = user.email;'))}`, ...more })).toEqual(["manual `seen`"]);
  });
});
