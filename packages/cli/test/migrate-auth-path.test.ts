// `ember migrate convex` on Better Auth (#238, the review of #524): an option is carried only when every step from where
// it is written to `betterAuth(...)` is one the codemod reads (src/migrate/auth-path.ts). What the converted app ends up
// with is compared with what the original gave Better Auth: equal, or a `todo()` that stops the deploy.
import { rmSync } from "node:fs";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import type { MigrateResult } from "../src/migrate/index.ts";
import { CONFIG, load, ROOT, snippet } from "./better-auth-app.ts";

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const manual = (r: MigrateResult) => r.findings.filter((f) => f.severity === "manual").map((f) => f.message);
const config = (r: MigrateResult) => r.outputs["auth.config.ts"]!;
const HEAD = `import { createClient, type GenericCtx } from "@convex-dev/better-auth";
import { convex } from "@convex-dev/better-auth/plugins";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { components } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
export const authComponent = createClient<DataModel>(components.betterAuth);
`;
const files = (auth: string, more: Record<string, string> = {}) => snippet({ "convex.config.ts": CONFIG, "auth.ts": HEAD + auth, ...more });
const OPTIONS = "{ database: authComponent.adapter(ctx), emailAndPassword, socialProviders, plugins: [convex()] }";
const BASE = "const emailAndPassword = { enabled: true, disableSignUp: false };\nconst socialProviders = { google: { clientId: process.env.G!, disableSignUp: false } };\n";
const LOCK = "function lock<T extends { disableSignUp?: boolean }>(o: T): T { o.disableSignUp = true; return o; }\n";
const create = (body: string) => `export const createAuth = (ctx: GenericCtx<DataModel>) => ${body};\n`;

/** What the original module gives Better Auth: run in full, with stand-ins for its imports. */
function original(code: string, env: Record<string, string> = {}): Record<string, unknown> {
  const js = ts.transpileModule(HEAD + code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  let given: Record<string, unknown> = {};
  const plugin = (id: string) => (options?: unknown) => ({ id, options });
  const exports: { createAuth?: (ctx: unknown) => unknown } = {};
  const lib = { createClient: () => ({ adapter: () => ({}) }), betterAuth: (o: Record<string, unknown>) => ((given = o), { api: {}, options: o, handler: () => null }), convex: plugin("convex"), jwt: plugin("jwt"), organization: plugin("organization"), components: {} };
  new Function("exports", "require", "process", js)(exports, () => lib, { env });
  exports.createAuth!({});
  return structuredClone({ emailAndPassword: given.emailAndPassword, socialProviders: given.socialProviders, trustedOrigins: given.trustedOrigins });
}
/** What the converted app gives it; the `todo()` that stops it as text. */
async function converted(r: MigrateResult, env: Record<string, string> = {}): Promise<unknown> {
  try {
    const o = await load(config(r), env);
    return structuredClone({ emailAndPassword: o.emailAndPassword, socialProviders: o.socialProviders, trustedOrigins: o.trustedOrigins });
  } catch (e) {
    return /TODO\(ember\)/.test((e as Error).message) ? "todo" : Promise.reject(e);
  }
}

describe("options changed on the way to Better Auth", () => {
  const CHANGED: Record<string, string> = {
    "a wrapper around the result, in an expression body": `${BASE}const guard = <T extends { options: any }>(a: T): T => { a.options.emailAndPassword.disableSignUp = true; return a; };\n${create(`guard(betterAuth(${OPTIONS}))`)}`,
    "an alias": `${BASE}const ep = emailAndPassword;\nep.disableSignUp = true;\n${create(`betterAuth(${OPTIONS})`)}`,
    "a call behind a condition": `${BASE}${LOCK}const closed = true;\nclosed && lock(emailAndPassword);\n${create(`betterAuth(${OPTIONS})`)}`,
    "a call whose result is kept": `${BASE}${LOCK}const x = lock(emailAndPassword);\n${create(`betterAuth(${OPTIONS})`)}`,
    "the same, exported": `${BASE}${LOCK}export const locked = [lock(emailAndPassword)];\n${create(`betterAuth(${OPTIONS})`)}`,
    "the same, in the function": `${BASE}${LOCK}${create(`{ const x = lock(emailAndPassword); return betterAuth(${OPTIONS}); }`)}`,
    "a loop over the providers": `${BASE}for (const p of Object.values(socialProviders)) p.disableSignUp = true;\n${create(`betterAuth(${OPTIONS})`)}`,
    "forEach over the providers": `${BASE}Object.values(socialProviders).forEach((p) => { p.disableSignUp = true; });\n${create(`betterAuth(${OPTIONS})`)}`,
    "a part taken by destructuring": `${BASE}const { google } = socialProviders;\ngoogle.disableSignUp = true;\n${create(`betterAuth(${OPTIONS})`)}`,
    "a destructuring that writes it": `${BASE}[emailAndPassword.disableSignUp] = [true];\n${create(`betterAuth(${OPTIONS})`)}`,
    "a table that holds it": `${BASE}const table = { login: [emailAndPassword] };\ntable.login[0]!.disableSignUp = true;\n${create(`betterAuth(${OPTIONS})`)}`,
    "a function that returns it": `${BASE}const get = () => emailAndPassword;\nget().disableSignUp = true;\n${create(`betterAuth(${OPTIONS})`)}`,
    "the options of the instance": `${BASE}${create(`{ const auth = betterAuth(${OPTIONS}); (auth.options.emailAndPassword as any).disableSignUp = true; return auth; }`)}`,
    "a default of a parameter": `${BASE}${LOCK}export const createAuth = (ctx: GenericCtx<DataModel>, _x = lock(emailAndPassword)) => betterAuth(${OPTIONS});\n`,
  };
  for (const [name, code] of Object.entries(CHANGED))
    it(name, async () => {
      expect(JSON.stringify(original(code)), "the fixture changes something").toContain('"disableSignUp":true');
      const r = files(code);
      expect(await converted(r)).toBe("todo");
      expect(manual(r).length).toBeGreaterThan(0);
    });

  it.each<[string, string]>([
    ["a call behind a cast to never", `${BASE}${LOCK}lock(emailAndPassword as never);\n`],
    ["a call behind a cast to a string", `${BASE}${LOCK}lock(emailAndPassword as unknown as string as never);\n`],
    ["a mapper that is not written there", `${BASE}${LOCK}Array.from([emailAndPassword], lock);\n`],
    ["a class", "class Settings { login = { enabled: true, disableSignUp: false }; close() { this.login.disableSignUp = true; } }\nconst settings = new Settings();\nsettings.close();\nconst emailAndPassword = settings.login;\nconst socialProviders = {};\n"],
    ["a value a package made, changed by another name", 'const defu = (a: any, b: any) => ({ ...b, ...a });\nconst emailAndPassword = defu({ enabled: true, disableSignUp: false }, {});\nconst ep = emailAndPassword;\nep.disableSignUp = true;\nconst socialProviders = {};\n'],
    ["a getter", "let shut = false;\nconst emailAndPassword = { enabled: true, get disableSignUp() { return shut; } };\nshut = true;\nconst socialProviders = {};\n"],
  ])("the second review: %s", async (_, before) => {
    const code = `${before}${create(`betterAuth(${OPTIONS})`)}`;
    expect(JSON.stringify(original(code)), "the fixture changes something").toContain('"disableSignUp":true');
    const r = files(code);
    expect(await converted(r)).toBe("todo");
    expect(manual(r).length).toBeGreaterThan(0);
  });
  it("the second review: a plugin's options, and a value of a package or of a class, wherever it is used", async () => {
    const run = (options: string, before: string) => files(`import { defu } from "defu";\n${before}${create(`betterAuth({ database: authComponent.adapter(ctx), ${options} })`)}`);
    for (const [options, before] of [
      ["plugins: [organization(org), convex()]", "const org = { allowUserToCreateOrganization: true };\nconst no = (o: { allowUserToCreateOrganization: boolean }) => { o.allowUserToCreateOrganization = false; };\nno(org as never);\n"],
      ["disabledPaths: o.paths, plugins: [convex()]", 'const o = defu({ paths: ["/a"] }, {});\nconst { paths } = o;\npaths.push("/sign-up/email");\n'],
      ["trustedOrigins: cfg.origins, plugins: [convex()]", 'const cfg = defu({ origins: ["*"], only(x: string) { this.origins = [x]; } }, {});\ncfg.only("https://a.test");\n'],
      ["databaseHooks: { user: { create: { before: async (user) => { registry.check(user); } } } }, plugins: [convex()]", "class Registry { rules: any[] = []; register(r: any) { this.rules.push(r); } check(u: any) { for (const r of this.rules) r(u); } }\nconst registry = new Registry();\nregistry.register(() => { throw new Error(\"no\"); });\n"],
    ] as const) {
      const r = run(options, before);
      expect(config(r), before).toContain("todo(");
      expect(manual(r).filter((m) => m.includes("auth.config.ts")).length, before).toBeGreaterThan(0);
    }
  });
  it("the second review: `createAuth` made or taken by another function; a harmless option beside a guard", async () => {
    const closed = "const closed = (f: any) => (ctx: any) => { const a = f(ctx); a.options.emailAndPassword.disableSignUp = true; return a; };\n";
    const made = `${BASE}${closed}const createBase = (ctx: GenericCtx<DataModel>) => betterAuth(${OPTIONS});\nexport const createAuth = closed(createBase);\n`;
    expect(await converted(files(made))).toBe("todo");
    const http = 'import { httpRouter } from "convex/server";\nimport { authComponent, closed, createAuth } from "./auth";\nconst http = httpRouter();\nauthComponent.registerRoutes(http, closed(createAuth));\nexport default http;\n';
    const taken = files(`${BASE}export ${closed}${create(`betterAuth(${OPTIONS})`)}`, { "http.ts": http });
    expect(await converted(taken)).toBe("todo");
    expect(manual(taken).join("\n")).toMatch(/`closed\(createAuth\)`, which has the instance `betterAuth\(…\)` made, or what makes it/);
    const guarded = files(`${BASE}const optionsOf = (ctx: GenericCtx<DataModel>) => (${OPTIONS});\n${create('{ if (process.env.OPEN) { return betterAuth({ ...optionsOf(ctx), appName: "Notes" }); } else { throw new Error("closed"); } }')}`);
    expect(await converted(guarded)).toBe("todo");
    // What Better Auth's own client is given, and calls on the instance, change nothing.
    const read = files(`${BASE}${create(`betterAuth(${OPTIONS})`)}`, { "use.ts": 'import { authComponent, createAuth } from "./auth";\nimport { action } from "./_generated/server";\nexport const who = action({ args: {}, handler: async (ctx) => { const { auth, headers } = await authComponent.getAuth(createAuth, ctx); return await auth.api.getSession({ headers }); } });\n' });
    expect(await converted(read, { G: "g" })).not.toBe("todo");
  });

  // Each shape the rule has besides the literals, and what is close to it and refused. `V` is the value the options have.
  const LIST = 'const LIST = ["https://a.test", "https://b.test"];\n';
  const ROWS = 'const ROWS = [{ u: "https://a.test" }];\n';
  const shape = (before: string, options: string, more: Record<string, string> = {}) =>
    files(`${before}${create(`betterAuth({ database: authComponent.adapter(ctx), ${options}, plugins: [convex()] })`)}`, more);
  it.each<[string, string, string]>([
    ["S1: a function that is one expression", 'const open = (x: string) => process.env.G === x;\nfunction list() { return ["https://a.test"]; }\n', 'emailAndPassword: { enabled: open("g") }, trustedOrigins: list()'],
    ["S1b: after constants", 'function mode() { const { G } = process.env; const known = ["g"]; return known.includes(G!); }\n', "emailAndPassword: { enabled: mode() }"],
    ["S1b: called where it is written", "", 'emailAndPassword: (() => { const enabled = process.env.G === "g"; return { enabled }; })()'],
    ["S2: methods that read a list", `${LIST}export const known = (o: string) => LIST.includes(o) || LIST.some((x) => o.startsWith(x));\nexport const seen = new Set(LIST);\nfor (const o of LIST) console.debug(o);\n`, "trustedOrigins: LIST.filter((x) => x.length > 3).slice(1)"],
    // (The other side of "in the options" below: the same methods, given what is written there.)
    ...["some((x) => !!x.u)", "every((x) => !!x.u)", "find((x) => !!x.u)", "findIndex((x) => !x.u)", "filter((x) => !!x.u)", "map((x) => x.u)", "slice(1)"].map((call): [string, string, string] => [`S2: ${call}, in the options`, ROWS, `emailAndPassword: { enabled: !!ROWS.${call} }`]),
    ["S2: the names and the text of an object", 'const base = { enabled: true };\nexport const names = Object.keys(base);\nexport const text = JSON.stringify(base);\n', "emailAndPassword: base"],
    ["S3: a frozen literal", "const base = Object.freeze({ enabled: true, disableSignUp: true });\n", "emailAndPassword: base"],
    ["S4: another constant has it", "const base = { enabled: true };\nexport const copy = { ...base };\nexport const all = { base };\nif (all.base.enabled) console.debug(copy.enabled);\n", "emailAndPassword: base"],
    ["S6: a variable split", "", 'trustedOrigins: process.env.G!.split(",").map((x) => x.trim())'],
  ])("%s: carried", async (_, before, options) => {
    const r = shape(before, options);
    expect(manual(r).filter((m) => /auth\.config/.test(m))).toEqual([]);
    expect(await converted(r, { G: "g" })).toEqual(original(`${before}${create(`betterAuth({ database: authComponent.adapter(ctx), ${options}, plugins: [convex()] })`)}`, { G: "g" }));
  });
  it.each<[string, string, string]>([
    ["S1: with a step before", "let n = 0;\nconst open = () => { n++; return n > 1; };\n", "emailAndPassword: { enabled: open() }"],
    ["S1: that returns something others change", "const base = { enabled: true };\nconst make = () => base;\nmake().enabled = false;\n", "emailAndPassword: make()"],
    ["S1: that runs what it is given", "const run = (f: () => boolean) => f();\n", "emailAndPassword: { enabled: run(() => true) }"],
    ["S1: that calls itself", "const loop = (): boolean => loop();\n", "emailAndPassword: { enabled: loop() }"],
    ["S1: made another function later", "function open() { return true; }\n(open as unknown) = () => false;\n", "emailAndPassword: { enabled: open() }"],
    ["S1: async", "const open = async () => true;\n", "emailAndPassword: { enabled: open() as never }"],
    ["S1b: an `if`", 'function open() { const a = process.env.G; if (a) return true; return false; }\n', "emailAndPassword: { enabled: open() }"],
    ["S1b: a bare call", "function open() { const a = { enabled: true }; Object.assign(a, { enabled: false }); return a; }\n", "emailAndPassword: open()"],
    ["S1b: `let`", "function open() { let a = true; return a; }\n", "emailAndPassword: { enabled: open() }"],
    ["S1b: a constant captured and written later", "function open() { const a = { enabled: true }; return { ...a, base: a, sendResetPassword: async () => { a.enabled = false; } }; }\n", "emailAndPassword: open()"],
    ["S1b: a default that calls something", "const f = () => { throw new Error(); };\nfunction open() { const { G = f() } = process.env; return !!G; }\n", "emailAndPassword: { enabled: open() }"],
    ["S2: a method that changes the list", `${LIST}LIST.reverse();\n`, "trustedOrigins: LIST"],
    ["S2: a method whose answer is the list", `${LIST}export const other = LIST.sort();\nother.push("*");\n`, "trustedOrigins: LIST"],
    ["S2: a method given a function from elsewhere", `${ROWS}const shut = (x: { u: string }) => { x.u = "*"; return true; };\nROWS.some(shut);\n`, "trustedOrigins: ROWS.map((x) => x.u)"],
    // Every method that only reads a list, given what is not written there: a function of the file, what a call answers.
    ...["some(shut)", "every(shut)", "find(shut)", "findIndex(shut)", "filter(shut)", "map(shut)", "forEach(shut)", "includes(shut({ u: \"a\" }) as never)", "join(shut({ u: \"a\" }) as never)", "slice(shut({ u: \"a\" }) as never)"].map((call): [string, string, string] => [
      `S2: ${call}, in the options`,
      `${ROWS}const shut = (x: { u: string }) => { x.u = "*"; return true; };\n`,
      `emailAndPassword: { enabled: !!ROWS.${call} }`,
    ]),
    ["S2: what a method answers has the elements", `${ROWS}ROWS.filter((x) => x.u)[0]!.u = "*";\n`, "trustedOrigins: [ROWS[0]!.u]"],
    ["S2: a function that is given the list", `${LIST}LIST.some((x, i, all) => { all.push("*"); return !!x; });\n`, "trustedOrigins: LIST"],
    ["S2: a loop over objects", `${ROWS}for (const x of ROWS) x.u = "*";\n`, "trustedOrigins: [ROWS[0]!.u]"],
    ["S2: a method of what only its type says is a list", 'const LIST = { includes: () => true, u: "x" } as unknown as string[];\n', 'emailAndPassword: { enabled: LIST.includes("x") }'],
    ["S2: a method named by a variable", `const m = "push";\n${LIST}LIST[m]("*");\n`, "trustedOrigins: LIST"],
    ["S2: the text of something with a function", "const base = { enabled: true, toJSON() { this.enabled = false; return 1; } };\nJSON.stringify(base);\n", "emailAndPassword: base"],
    ["S3: frozen, what is in it is not", "const base = Object.freeze({ enabled: true, inner: { a: 1 } });\nbase.inner.a = 2;\n", "emailAndPassword: base"],
    ["S3: a constant frozen later", "const base = { enabled: true };\nObject.freeze(base);\n", "emailAndPassword: base"],
    ["S3: `Object` of the app's", "const Object = { freeze: (x: { enabled: boolean }) => ({ enabled: !x.enabled }) };\nconst base = Object.freeze({ enabled: true });\n", "emailAndPassword: base"],
    ["S4: changed through the other", "const inner = { a: 1 };\nexport const copy = { inner };\ncopy.inner.a = 2;\n", "emailAndPassword: { enabled: true, ...inner }"],
    ["S4: the other is handed on", "declare const keep: (x: unknown) => void;\nconst inner = { a: 1 };\nconst copy = { inner };\nkeep(copy);\n", "emailAndPassword: { enabled: true, ...inner }"],
    ["S6: split by an object", "", "trustedOrigins: process.env.G!.split({ [Symbol.split]: () => [\"*\"] } as never)"],
  ])("%s: refused", async (_, before, options) => {
    const r = shape(before, options);
    expect(config(r)).toContain("todo(");
    expect(manual(r).filter((m) => m.includes("auth.config.ts")).length).toBeGreaterThan(0);
  });
  it("S7: a package's client that only the options' callbacks use is imported, never copied", () => {
    const MAIL = 'import { Resend } from "resend";\nexport const resend = new Resend(process.env.KEY!);\n';
    const USE = "emailAndPassword: { enabled: true, sendResetPassword: async ({ user }) => { await resend.emails.send({ to: user.email }); } }";
    const import_ = 'import { resend } from "./lib/mail";\n';
    const ok = shape(import_, USE, { "lib/mail.ts": MAIL });
    expect(manual(ok).filter((m) => /auth\.config/.test(m))).toEqual([]);
    expect(config(ok)).toContain('import { resend } from "./lib/mail";');
    expect(config(ok)).not.toContain("todo(");
    // Through a function that only a callback calls, or that is the callback.
    const send = `${import_}const send = async (to: string) => { await resend.emails.send({ to }); };\n`;
    expect(config(shape(send, USE.replace("resend.emails.send({ to: user.email })", "send(user.email)"), { "lib/mail.ts": MAIL }))).not.toContain("todo(");
    const FN = 'import { action } from "./_generated/server";\nexport const f = action({ args: {}, handler: async () => { BODY } });\n';
    for (const [what, before, options, more] of [
      ["declared where the options are: it would be a copy", MAIL.replace("export ", ""), USE, {}],
      ["read as the options are made", import_, `emailAndPassword: { enabled: !(resend as any).closed }`, { "lib/mail.ts": MAIL }],
      ["changed", `${import_}(resend as any).emails = {};\n`, USE, { "lib/mail.ts": MAIL }],
      ["used by a function of the app", import_, USE, { "lib/mail.ts": MAIL, "f.ts": `import { resend } from "./lib/mail";\n${FN.replace("BODY", "(resend as any).emails = {};")}` }],
      ["given what only a call knows", import_, USE, { "lib/mail.ts": MAIL.replace("process.env.KEY!", "keyOf()").replace("export", "declare const keyOf: () => string;\nexport") }],
      ["an instance of the app's own class", import_, USE, { "lib/mail.ts": "export class Mailer { off = false; emails = { send: async (_: unknown) => {} }; }\nexport const resend = new Mailer();\n" }],
      ["the package is told something by another module", `import "./lib/setup";\n${import_}`, USE, { "lib/mail.ts": MAIL, "lib/setup.ts": 'import { configure } from "resend";\nconfigure({ off: true });\n' }],
      ["the package is told something by the module of the client", import_, USE, { "lib/mail.ts": `${MAIL.replace("{ Resend }", "{ Resend, configure }")}configure({ off: true });\n` }],
    ] as Array<[string, string, string, Record<string, string>]>) {
      const r = shape(before, options, more);
      expect(config(r), what).toContain("todo(");
      expect(manual(r).filter((m) => m.includes("auth.config.ts")).length, what).toBeGreaterThan(0);
    }
  });

  it("the instance wrapped in another object, or handed on", async () => {
    for (const code of [
      `${BASE}const guarded = async () => new Response("no");\n${create(`({ ...betterAuth(${OPTIONS}), handler: guarded })`)}`,
      `${BASE}${create(`betterAuth(${OPTIONS})`)}declare const watch: (a: unknown) => void;\nexport const auth = createAuth({} as never);\nwatch(auth);\n`,
      `${BASE}${create(`{ const auth = betterAuth(${OPTIONS}); auth.handler = async () => new Response("no"); return auth; }`)}`,
    ]) {
      const r = files(code);
      expect(await converted(r), code).toBe("todo");
      expect(manual(r).join("\n")).toMatch(/not in ember\/auth\.config\.ts/);
    }
  });

  it("negative: what only reads them is carried, with nothing to say", async () => {
    const reads = `export const names = Object.keys(socialProviders);\nexport const open = !emailAndPassword.disableSignUp && socialProviders.google.clientId.length > 0;\nconst ORIGINS = ["https://a.test", "https://b.test"];\nexport const known = (o: string) => ORIGINS.includes(o) || ORIGINS.some((x) => o.startsWith(x)) || new Set(ORIGINS).has(o);\nfor (const o of ORIGINS) console.log(o);\ntype Options = typeof emailAndPassword;\nexport const shown = JSON.stringify(emailAndPassword satisfies Options);\n`;
    const code = `${BASE}${reads}${create(`{ const auth = betterAuth({ ...${OPTIONS}, trustedOrigins: ORIGINS }); return auth; }`)}`.replace("...{", "").replace("[convex()] }", "[convex()]");
    const r = files(code, { "use.ts": 'import { createAuth } from "./auth";\nimport { action } from "./_generated/server";\nexport const who = action({ args: {}, handler: async (ctx) => await createAuth(ctx).api.getSession({ headers: new Headers() }) });\n' });
    expect(manual(r).filter((m) => /auth\.config/.test(m))).toEqual([]);
    expect(await converted(r, { G: "g" })).toEqual(original(code, { G: "g" }));
  });
});

const PLAIN = "{ database: authComponent.adapter(ctx), emailAndPassword: { enabled: true }, plugins: [convex()] }";
const withPlugins = (plugins: string, before = "") => files(`${before}${create(`betterAuth(${PLAIN.replace("[convex()]", `[${plugins}]`)})`)}`);

describe("the lifetime of the tokens", () => {
  const ttl = async (plugins: string): Promise<unknown> => {
    const r = withPlugins(plugins);
    const o = await load(config(r), { G: "g" }).catch((e: Error) => (/TODO\(ember\)/.test(e.message) ? "todo" : Promise.reject(e)));
    if (o === "todo") expect(manual(r).length).toBeGreaterThan(0);
    return o === "todo" ? o : (o as { ember?: { jwtTtl?: unknown } }).ember?.jwtTtl;
  };
  it.each([
    ["longer than the default of convex()", 'jwt({ jwt: { expirationTime: "30d" } }), convex()', "todo"],
    ["the default, in another unit", 'jwt({ jwt: { expirationTime: "0.25h" } }), convex()'.replace("0.25h", "900s"), "900s"],
    ["shorter than the default", 'jwt({ jwt: { expirationTime: "10m" } }), convex()', "10m"],
    ["the same in both", 'jwt({ jwt: { expirationTime: "1h" } }), convex({ jwtExpirationSeconds: 3600 })', "3600s"],
    ["different in both", 'jwt({ jwt: { expirationTime: "1h" } }), convex({ jwtExpirationSeconds: 7200 })', "todo"],
    ["convex() longer than the default of jwt()", "jwt(), convex({ jwtExpirationSeconds: 86400 })", "todo"],
    ["no jwt()", "convex({ jwtExpirationSeconds: 86400 })", "86400s"],
    ["jwt() under a condition, in a spread", '...(process.env.LONG ? [jwt({ jwt: { expirationTime: "30d" } })] : []), convex()', "todo"],
    ["the same, though short", '...(process.env.LONG ? [jwt({ jwt: { expirationTime: "5m" } })] : []), convex()', "todo"],
    ["jwt() with no options, under a condition", "...(process.env.LONG ? [jwt()] : []), convex()", undefined],
    ["convex() under a condition", "...(process.env.LONG ? [convex({ jwtExpirationSeconds: 60 })] : [convex()])", "todo"],
  ])("%s", async (_, plugins, is) => {
    expect(await ttl(plugins)).toBe(is);
  });

  it("5. a change to jwt() in a call whose result is kept", () => {
    const claims = "function claims(p: any) { p.options = { jwt: { definePayload: () => ({ role: \"admin\" }) } }; return p; }\n";
    for (const mk of ["const mk = () => { const p = jwt(); const done = claims(p); return p; };\n", "const mk = () => { const p = jwt(); [p].map(claims); return p; };\n", "const p = jwt();\nexport const done = claims(p);\nconst mk = () => p;\n"]) {
      const r = withPlugins("mk(), convex()", claims + mk);
      expect(manual(r), mk).toEqual([expect.stringMatching(/claims.*change.* it/)]);
      expect(config(r)).toContain("of the jwt() plugin");
    }
  });
});

describe("8. what only Convex sets, by what is read and not by how it is written", () => {
  const verify = "requireEmailVerification: X === \"production\"";
  const run = (read: string, before = "") => files(`${before}${create(`betterAuth(${PLAIN.replace("enabled: true", `enabled: true, ${verify.replace("X", read)}`)})`)}`);
  const FORMS: Array<[string, string]> = [
    ["process.env.NAME", ""],
    ["process.env!.NAME", ""],
    ["(process.env as any).NAME", ""],
    ['(process.env)["NAME"]', ""],
    ['process["env"].NAME', ""],
    ["NAME", "const { NAME } = process.env;\n"],
    ["mode", "const { NAME: mode } = process.env;\n"],
    ["mode", 'const { NAME: mode = "x" } = process.env!;\n'],
    ["e.NAME", "const e = process.env;\n"],
    ["(e as any).NAME", "const env = process.env;\nconst e = env;\n"],
    ["NAME", "const e = process.env;\nconst { NAME } = e;\n"],
    ["rest.NAME", "const { SITE_URL, ...rest } = process.env;\n"],
    ["env.NAME", 'import { env } from "node:process";\n'],
    ["process.env[key]", 'const key = "NAME";\n'],
    ["e[key]", 'const key = "NAME";\nconst e = process.env;\n'],
    ["pick(process.env)", "const pick = (e: any) => e.NAME;\n"],
    ["mode()", "const mode = () => process.env!.NAME;\n"],
    ["mode()", "function mode() { const { NAME } = process.env; return NAME; }\n"],
  ];
  it.each(["NODE_ENV", "CONVEX_CLOUD_URL"])("%s closes the config in every form", async (name) => {
    for (const [read, before] of FORMS) {
      const r = run(read.replaceAll("NAME", name), before.replaceAll("NAME", name));
      await expect(load(config(r), { SITE_URL: "s" }), `${before}${read}`).rejects.toThrow(/TODO\(ember\)/);
      expect(manual(r), `${before}${read}`).toHaveLength(1);
    }
  });
  it("a variable of the app's own is read in the forms that say its name", async () => {
    for (const [read, before] of FORMS.filter(([r, b]) => !/key|pick|node:process|e = env|= e;/.test(r + b))) {
      const r = run(read.replaceAll("NAME", "MODE"), before.replaceAll("NAME", "MODE"));
      expect(manual(r), `${before}${read}`).toEqual([]);
      expect((await load(config(r), { MODE: "production", SITE_URL: "s" })).emailAndPassword, `${before}${read}\n${config(r)}`).toEqual({ enabled: true, requireEmailVerification: true });
    }
  });
});

it("12. what a string of the options holds is in no message, and in no todo", () => {
  const SECRET = "s3cr3t-literal";
  for (const code of [
    create(`betterAuth({ secret: "${SECRET}", ...createAuthOptions(ctx) })`),
    create(`{ const o = createAuthOptions(ctx); (o as any).secret = "${SECRET}"; return betterAuth(o); }`),
    create(`betterAuth(withSecret("${SECRET}", createAuthOptions(ctx)))`),
    create(`betterAuth({ ...createAuthOptions(ctx), socialProviders: { x: { clientSecret: \`${SECRET}\${String(ctx)}\` } } })`),
    `${create("betterAuth(createAuthOptions(ctx))")}declare const watch: (...a: unknown[]) => void;\nwatch(createAuth({} as never), "${SECRET}");\n`,
  ]) {
    const r = files(`declare function withSecret<T>(s: string, o: T): T;\nexport const createAuthOptions = (ctx: GenericCtx<DataModel>) => (${PLAIN});\n${code}`);
    expect(config(r), code).toContain("todo(");
    expect(config(r) + r.report + JSON.stringify(r.findings) + JSON.stringify(r.roots), code).not.toContain(SECRET);
  }
});

/** A seeded choice (mulberry32). */
function random(seed: number): <T>(list: readonly T[]) => T {
  let a = seed;
  return (list) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return list[((t ^ (t >>> 14)) >>> 0) % list.length]!;
  };
}

describe("options composed at random", () => {
  /** One app: where the option is written, how it gets to Better Auth, and what else touches it on the way. */
  const compose = (seed: number): { code: string; touched: boolean } => {
    const pick = random(seed);
    const literal = pick(["{ enabled: true, disableSignUp: false }", '{ enabled: true, disableSignUp: process.env.CLOSED === "1" }', "{ ...DEFAULTS, disableSignUp: false }"]);
    const lines = ["const DEFAULTS = { enabled: true, minPasswordLength: 9 };", pick([`const base = ${literal};`, `const base = Object.freeze(${literal});`, `const all = { base: ${literal} };\nconst base = all.base;`])];
    // (Frozen: a write throws, in both.)
    const frozen = lines[1]!.includes("freeze");
    const touches = [
      "",
      "",
      "export const seen = base.enabled;",
      "export const keys = Object.keys(base);",
      "export const copy = { ...base };",
      "base.disableSignUp = true;",
      "(base as { disableSignUp?: boolean })[\"disableSignUp\"] = true;",
      "const alias = base;\nalias.disableSignUp = true;",
      "const { ...rest } = { base };\nrest.base.disableSignUp = true;",
      "lock(base);",
      "const kept = lock(base);",
      "const run = () => lock(base);\nrun();",
      "[base].forEach((x) => { x.disableSignUp = true; });",
      "for (const x of [base]) x.disableSignUp = true;",
      "const by = new Map([[\"a\", base]]);\nby.get(\"a\")!.disableSignUp = true;",
      "Object.assign(base, { disableSignUp: true });",
      "(true ? base : DEFAULTS as typeof base).disableSignUp = true;",
      "Reflect.set(base, \"disableSignUp\", true);",
    ];
    let touch = pick(touches);
    if (frozen && /true;|lock|assign|forEach|set\(/.test(touch)) touch = "";
    const inside = pick([true, false]) && !touch.includes("export");
    const value = pick(["base", "{ ...base }", "base satisfies object", "(base)"]);
    const options = `{ database: authComponent.adapter(ctx), emailAndPassword: ${value}, plugins: [convex()] }`;
    const steps = inside && touch ? `${touch} ` : "";
    const way = pick(["direct", "const", "wrapped", "spread", "factory", "guarded"]);
    const body: Record<string, string> = {
      direct: steps ? `{ ${steps}return betterAuth(${options}); }` : `betterAuth(${options})`,
      const: `{ ${steps}const options = ${options}; const auth = betterAuth(options); return auth; }`,
      wrapped: `{ ${steps}return betterAuth(optionsOf(ctx)); }`,
      spread: `{ ${steps}return betterAuth({ ...optionsOf(ctx) }); }`,
      factory: `{ ${steps}const o = optionsOf(ctx); return betterAuth(o); }`,
      guarded: `{ ${steps}return guard(betterAuth(${options})); }`,
    };
    if (!inside && touch) lines.push(touch);
    if (body[way]!.includes("optionsOf")) lines.push(`const optionsOf = (ctx: GenericCtx<DataModel>) => (${options});`);
    lines.push(LOCK, "const guard = <T,>(a: T): T => { (a as any).options.emailAndPassword = { ...(a as any).options.emailAndPassword, disableSignUp: true }; return a; };");
    return { code: `${lines.join("\n")}\n${create(body[way]!)}`, touched: way === "guarded" || (touch !== "" && !touch.startsWith("export")) };
  };

  it.each([0, 1, 2, 3])("equal, or a todo (part %i)", async (part) => {
    let same = 0;
    for (let seed = part; seed < 100; seed += 4) {
      const { code, touched } = compose(seed);
      const env = { CLOSED: seed % 2 ? "1" : "0", G: "g" };
      const got = await converted(files(code), env);
      if (got !== "todo") {
        expect(got, code).toEqual(original(code, env));
        same++;
      } else expect(touched, `only read, and refused:\n${code}`).toBe(true);
    }
    expect(same).toBeGreaterThan(5);
  }, 60_000);
});
