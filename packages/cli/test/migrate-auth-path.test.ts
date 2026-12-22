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
