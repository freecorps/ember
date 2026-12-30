// `ember migrate convex` on Better Auth (#238 item 1): what the codemod cannot carry over makes the converted app fail
// closed, and is a manual item. Options given beside the ones it reads, hooks and plugins it cannot move, names with no
// target, and references to the component by another name: none is dropped, weakened, or left to tsc.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { HIDDEN_FIELDS } from "../../auth/src/hidden.ts";
import { SECRET } from "../src/migrate/better-auth.ts";
import { NOT_CONVERTED_FILE } from "../src/migrate/auth-compat.ts";
import type { MigrateResult } from "../src/migrate/index.ts";
import { app, CONFIG, found, HEAD, HTTP, inAction, inQuery, load, message, project, read, ROOT, setup, snippet, verify } from "./better-auth-app.ts";
import { refuseAuthTodos } from "../src/auth-todo.ts";
import { buildWorker } from "../src/build.ts";
import { projectFrom, type EmberConfigFile } from "../src/config.ts";
import { migrateConvex } from "../src/migrate/index.ts";

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const manual = (r: MigrateResult, code: string) => r.findings.filter((f) => f.code === code && f.severity === "manual").map((f) => f.message);
const config = (r: MigrateResult) => r.outputs["auth.config.ts"]!;
/** The options as a factory's body (`createAuthOptions`), then `createAuth`. */
const factory = (body: string, create = "betterAuth(createAuthOptions(ctx))", more = "") =>
  snippet({
    "convex.config.ts": CONFIG,
    "auth.ts": `import { createClient, type GenericCtx } from "@convex-dev/better-auth";
import { convex } from "@convex-dev/better-auth/plugins";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { components } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
export const authComponent = createClient<DataModel>(components.betterAuth);
${more}export const createAuthOptions = (ctx: GenericCtx<DataModel>) => ${body};
export const createAuth = (ctx: GenericCtx<DataModel>) => ${create};
`,
  });
const LITERAL = "({ database: authComponent.adapter(ctx), emailAndPassword: { enabled: true }, plugins: [organization(), convex()] })";
describe("options on the way to betterAuth()", () => {
  it("carried whole: constants, a wrapper that only returns them, the function form", async () => {
    for (const r of [
      factory(LITERAL),
      factory(`{ const options = ${LITERAL.slice(1, -1)}; return options; }`),
      factory(LITERAL, "{ const options = optionsOf(ctx); return betterAuth(options); }", "const optionsOf = (ctx: GenericCtx<DataModel>) => createAuthOptions(ctx);\n"),
      factory(LITERAL, "betterAuth({ ...createAuthOptions(ctx) })"),
      factory(`{ const appUrl = process.env.SITE_URL!; console.log("x"); return { baseURL: appUrl, ${LITERAL.slice(2)}; }`.replace("] });", "] };").replace("] })", "] }")),
    ]) {
      expect(manual(r, "auth-config")).toEqual([]);
      expect(config(r)).not.toContain("todo(");
      expect((await load(config(r))).emailAndPassword).toEqual({ enabled: true });
    }
  });

  it("a value over several lines keeps each one, in the options and in a constant", async () => {
    const KEY = "-----BEGIN KEY-----\n    four\n\n\ttab\nnone\n-----END KEY-----";
    const MAIL = "<p>\n  Hi x\n    <b>there</b>\n</p>";
    const body = (key: string) => `{
    const mail = (name: string) => \`${MAIL.replace("x", "${[\n      name,\n    ].join()}")}\`;
    return {
      database: authComponent.adapter(ctx),
      appName: \`${KEY}\`,
      advanced: { cookiePrefix: ${key}, cookies: { a: { name: mail("x") }, b: { name: "b\\
      b" } } },
      plugins: [convex()],
    };
  }`;
    const r = factory(body("KEY"), undefined, `const KEY = \`${KEY}\`;\n`);
    expect(manual(r, "auth-config")).toEqual([]);
    // Moved into the function, with the code around them (a template's `${…}` too) at its new indentation.
    expect(config(r)).toContain("\n  const KEY = `-----BEGIN KEY-----\n    four\n");
    expect(config(r)).toContain("\n    appName: `-----BEGIN KEY-----\n    four\n");
    const o = await load(config(r));
    expect(o).toMatchObject({ appName: KEY, advanced: { cookiePrefix: KEY, cookies: { a: { name: MAIL }, b: { name: "b      b" } } } });
    // Without a function around it (nothing to carry), nothing moves right.
    const plain = await load(config(app("", { plugins: "", options: `appName: \`${KEY}\`,` })));
    expect(plain.appName).toBe(KEY);
  });

  it("anything else that may change them closes the config, with a manual item each", async () => {
    const cases: Array<[MigrateResult, RegExp]> = [
      [factory(`{ const options = ${LITERAL.slice(1, -1)}; options.emailAndPassword.disableSignUp = true; return options; }`), /disableSignUp = true/],
      [factory(`{ if (!ctx) throw new Error("no"); return ${LITERAL}; }`), /if \(!ctx\)/],
      [factory(LITERAL, "betterAuth({ ...createAuthOptions(ctx), ...hardening })", "const hardening = { emailAndPassword: { enabled: true, disableSignUp: true } };\n"), /\.\.\.hardening/],
      [factory(LITERAL, "betterAuth(harden(createAuthOptions(ctx)))", "const harden = <T,>(o: T): T => ({ ...o, emailAndPassword: { enabled: false } });\n"), /harden\(createAuthOptions\(ctx\)\)/],
      [factory(LITERAL, "{ const options = createAuthOptions(ctx); options.emailAndPassword.disableSignUp = true; return betterAuth(options); }"), /disableSignUp = true/],
      [factory(LITERAL, "betterAuth({ ...createAuthOptions(ctx), emailAndPassword: { enabled: false } })"), /`emailAndPassword`, given beside/],
      [factory(LITERAL, "start(createAuthOptions(ctx))", 'const start = (o: unknown) => o;\n'), /no `betterAuth\(…\)` call that takes them/],
    ];
    for (const [r, what] of cases) {
      const messages = manual(r, "auth-config");
      expect(messages, String(what)).toHaveLength(1);
      expect(messages[0]).toMatch(what);
      expect(config(r)).toMatch(/\n {2}void todo\("/);
      await expect(load(config(r)), String(what)).rejects.toThrow(/TODO\(ember\): ember\/auth\.config\.ts is missing/);
    }
  });

  it("ember codegen goes on with a closed config, and says what to port", async () => {
    const dir = project("codegen");
    mkdirSync(join(dir, "convex"));
    writeFileSync(join(dir, "convex", "schema.ts"), 'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n');
    writeFileSync(join(dir, "convex", "convex.config.ts"), CONFIG);
    writeFileSync(join(dir, "convex", "http.ts"), HTTP);
    writeFileSync(join(dir, "convex", "auth.ts"), setup().replace("betterAuth({", "betterAuth({ ...hardening,").replace("export const createAuth", "const hardening = Object.assign({}, { emailAndPassword: { enabled: false } });\nexport const createAuth"));
    const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
    expect(manual(r, "auth-config")).toEqual([expect.stringMatching(/`\.\.\.hardening` did not move/)]);
    const v = await verify(join(dir, "ember"), false);
    expect(v.codegenError).toBeUndefined();
    expect(v.codegenWarnings.join("\n")).toMatch(/ember\/auth\.config\.ts is missing[^]*\.\.\.hardening/);
    await expect(load(config(r))).rejects.toThrow(/TODO\(ember\): ember\/auth\.config\.ts is missing \.\.\.hardening/);
  }, 60_000);

  it("ember codegen lists everything that is missing, and types the rest", async () => {
    const dir = project("codegen-all");
    mkdirSync(join(dir, "convex"));
    writeFileSync(join(dir, "convex", "schema.ts"), 'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n');
    writeFileSync(join(dir, "convex", "convex.config.ts"), CONFIG);
    writeFileSync(join(dir, "convex", "http.ts"), HTTP);
    writeFileSync(join(dir, "convex", "auth.ts"), setup().replace("betterAuth({", 'betterAuth({ emailVerification: { sendOnSignUp: process.env.NODE_ENV === "test" },').replace("plugins: [", "plugins: [made(1), made(2), ").replace("export const createAuth", "declare function made(n: number): never;\nexport const createAuth"));
    const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
    const v = await verify(join(dir, "ember"), false);
    expect(v.codegenError).toBeUndefined();
    const missing = v.codegenWarnings.filter((w) => w.includes("ember/auth.config.ts is missing"));
    expect(missing).toEqual([expect.stringMatching(/NODE_ENV/), expect.stringMatching(/made\(1\).*the plugin's tables/), expect.stringMatching(/made\(2\).*the plugin's tables/)]);
    expect(manual(r, "auth-config")).toHaveLength(3);
  }, 60_000);

  it("what a callback did is refused by the deploy: a throw there comes too late, or is only logged", async () => {
    const dir = project("codegen-callbacks");
    mkdirSync(join(dir, "convex"));
    writeFileSync(join(dir, "convex", "schema.ts"), 'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n');
    writeFileSync(join(dir, "convex", "convex.config.ts"), CONFIG);
    const uses = "await ctx.runQuery(null as never);";
    const callbacks = `emailAndPassword: { enabled: true, onPasswordReset: async () => { ${uses} } },
    emailVerification: { sendOnSignUp: true, sendVerificationEmail: async () => { ${uses} } },
    databaseHooks: { user: { create: { after: async () => { ${uses} }, before: async () => { if (process.env.NODE_ENV === "test") throw new Error("no"); } } } },`;
    writeFileSync(join(dir, "convex", "http.ts"), HTTP);
    writeFileSync(join(dir, "convex", "auth.ts"), setup().replace("emailAndPassword: { enabled: true },", callbacks));
    const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
    expect(manual(r, "auth-config")).toHaveLength(4);
    for (const m of manual(r, "auth-config")) expect(m).toMatch(/`todo\(…\)`.*`ember deploy` refuses/);
    // A sender's throws as Better Auth calls it: it only logs what a promise rejects with (#1037; auth's test/node/send-sites.test.ts).
    expect(config(r)).toMatch(/sendVerificationEmail: \(\) => \{\s*todo\(/);
    // Codegen runs none of them, and says nothing of them.
    const v = await verify(join(dir, "ember"), false);
    expect(v.codegenError).toBeUndefined();
    expect(v.codegenWarnings.filter((w) => w.includes("is missing"))).toEqual([]);
    const app = projectFrom(dir, { project: "migrated", compatibilityDate: "2026-01-01", functionsDir: "ember", environments: {} } as unknown as EmberConfigFile);
    const left = (await buildWorker(app)).authTodosLeft;
    const lines = config(r).split("\n");
    expect(left?.map((p) => lines[Number(p.split(":")[1]) - 1]!.trim())).toEqual([
      expect.stringMatching(/^todo\("emailAndPassword\.onPasswordReset/),
      expect.stringMatching(/^todo\("emailVerification\.sendVerificationEmail/),
      expect.stringMatching(/todo\("databaseHooks\.user\.create\.after|todo\("process\.env\.NODE_ENV/),
      expect.stringMatching(/todo\("databaseHooks\.user\.create\.after|todo\("process\.env\.NODE_ENV/),
    ]);
    expect(() => refuseAuthTodos(undefined, left)).toThrow(/^nothing was deployed/);
  }, 60_000);

  it("a constant that changes after it is made is not copied as it was", async () => {
    const r = factory(LITERAL.replace("plugins:", "trustedOrigins: origins, plugins:"), undefined, 'const origins = ["https://a.test"];\norigins.pop();\n');
    expect(manual(r, "auth-config")).toEqual([expect.stringMatching(/`trustedOrigins` did not move.*`origins`, which changes after it is made/)]);
    await expect(load(config(r))).rejects.toThrow(/trustedOrigins/);
    const pushed = factory(LITERAL.replace("[organization(), convex()]", "plugins"), undefined, "const plugins = [convex()];\nplugins.push(organization() as never);\n");
    expect(config(pushed)).toContain("replicate: { organization: true }");
    await expect(load(config(pushed))).rejects.toThrow(/plugins/);
    const elsewhere = snippet({
      "convex.config.ts": CONFIG,
      "base.ts": "export const password = { enabled: true, disableSignUp: false };\n",
      "auth.ts": setup({ options: "emailAndPassword: password," }).replace("export const authComponent", 'import { password } from "./base";\npassword.disableSignUp = true;\nexport const authComponent'),
    });
    expect(manual(elsewhere, "auth-config")).toEqual([expect.stringMatching(/`password` \(\.\/base\), which auth\.ts:\d+ changes/)]);
    await expect(load(config(elsewhere))).rejects.toThrow(/emailAndPassword/);
    // Read, not changed.
    const same = factory(LITERAL.replace("plugins:", "trustedOrigins: origins, plugins:"), undefined, 'const origins = ["https://a.test"];\nexport const first = origins.map((o) => o)[0];\n');
    expect(config(same)).toContain('const origins = ["https://a.test"];');
  });

  it("a hook that cannot move refuses; an option that cannot move stops the load; appName is left out", async () => {
    const more = "const inviteOnly = (ctx: GenericCtx<DataModel>) => async () => { await ctx.runQuery(null as never); };\n";
    const hook = factory(LITERAL.replace("plugins:", "databaseHooks: { user: { create: { before: inviteOnly(ctx) } } }, plugins:"), undefined, more);
    expect(manual(hook, "auth-config")).toEqual([expect.stringMatching(/`databaseHooks\.user\.create\.before` did not move.*`todo\(…\)` throws there.*`ember deploy` refuses/)]);
    const options = await load(config(hook));
    await expect((options.databaseHooks!.user!.create!.before as () => Promise<unknown>)()).rejects.toThrow(/is missing databaseHooks\.user\.create\.before/);

    const option = factory(LITERAL.replace("emailAndPassword: { enabled: true }", "emailAndPassword: { enabled: true, disableSignUp: closed(ctx) }"), undefined, "const closed = (ctx: GenericCtx<DataModel>) => !ctx;\n");
    expect(manual(option, "auth-config")).toEqual([expect.stringMatching(/`emailAndPassword\.disableSignUp` did not move.*`ember deploy` refuses/)]);
    await expect(load(config(option))).rejects.toThrow(/disableSignUp/);

    const name = factory(LITERAL.replace("plugins:", "appName: nameOf(ctx), plugins:"), undefined, "const nameOf = (ctx: GenericCtx<DataModel>) => String(ctx);\n");
    expect(manual(name, "auth-config")).toEqual([expect.stringMatching(/`appName` was left out/)]);
    expect((await load(config(name))).appName).toBeUndefined();
  });

  it("the last two options both go, with no comma after them", () => {
    const r = factory("({ emailAndPassword: { enabled: true }, plugins: [organization()], secret: process.env.S, database: authComponent.adapter(ctx) })");
    expect(config(r)).toContain("plugins: [organization()],\n");
    const plugins = factory('({ database: authComponent.adapter(ctx), plugins: [organization(), convex(), convex()] })');
    expect(config(plugins)).toContain("plugins: [organization()],");
  });

  it("a comment after the last option does not take the settings that follow with it", async () => {
    for (const tail of ["// shown in mail", "/* shown in mail */", ", // shown in mail", ", /* shown in mail */", '// not "closed, `or this'])
      for (const last of ['appName: "x"', "trustedOrigins: [`https://a.test`]", "emailAndPassword: { enabled: true, /* on */ }"]) {
        const r = factory(`({ database: authComponent.adapter(ctx), plugins: [organization(), convex({ jwtExpirationSeconds: 3600 })], ${last} ${tail}\n })`);
        expect(config(r)).toContain(tail.replace(/^, /, ""));
        expect((await load(config(r))).ember, `${last} ${tail}`).toMatchObject({ jwtTtl: "3600s", replicate: { organization: true } });
      }
  });

  it("a condition with a branch not known here leaves the option out: an item, and a file that does not load", async () => {
    const more = "const pluginsOf = (ctx: GenericCtx<DataModel>) => (ctx ? [organization()] : []);\n";
    for (const plugins of ["ctx ? [...pluginsOf(ctx), convex()] : [organization(), convex()]", "ctx ? pluginsOf(ctx) : [organization(), convex()]"]) {
      const r = factory(LITERAL.replace("[organization(), convex()]", plugins), undefined, more);
      expect(manual(r, "auth-config").join("\n"), plugins).toContain("`plugins` did not move to ember/auth.config.ts: it needs `ctx`");
      expect(config(r)).toContain("replicate: { organization: true }");
      await expect(load(config(r)), plugins).rejects.toThrow(/plugins/);
    }
  });

  it("plugins given by a constant, a spread or a condition are read; organizations are never ruled out silently", async () => {
    const shared = factory(LITERAL.replace("[organization(), convex()]", "[...shared, convex()]"), undefined, "const shared = [organization({ teams: { enabled: true } })];\n");
    expect(config(shared)).toContain("replicate: { organization: true }");
    expect(manual(shared, "auth-config")).toEqual([]);
    const list = factory(LITERAL.replace("[organization(), convex()]", "plugins").replace("plugins: plugins", "plugins"), undefined, "const plugins = [organization(), convex()];\n");
    expect(config(list)).toContain("replicate: { organization: true }");
    expect(config(list)).not.toContain("convex(");
    expect(manual(list, "auth-config")).toEqual([]);

    const unknown = factory(LITERAL.replace("[organization(), convex()]", "pluginsOf(ctx)"), undefined, "const pluginsOf = (ctx: GenericCtx<DataModel>) => (ctx ? [organization()] : []);\n");
    expect(manual(unknown, "auth-config").join("\n")).toMatch(/whether `organization\(\)` is among these plugins is not known here/);
    expect(config(unknown)).toContain("replicate: { organization: true }");
    await expect(load(config(unknown))).rejects.toThrow(/plugins/);
  });

  it("what Convex's own plugin set: the token's lifetime, its claims, no cookie cache", async () => {
    const ttl = factory(LITERAL.replace("convex()", "convex({ jwtExpirationSeconds: 3600 })"));
    expect((await load(config(ttl))).ember).toMatchObject({ jwtTtl: "3600s" });
    const nested = factory(LITERAL.replace("convex()", "convex({ jwt: { expirationSeconds: TTL } })"), undefined, "const TTL = 60 * 60;\n");
    expect((await load(config(nested))).ember).toMatchObject({ jwtTtl: "3600s" });
    const claims = factory(LITERAL.replace("convex()", "convex({ jwt: { definePayload: ({ user }) => ({ role: user.role }) } })"));
    expect(manual(claims, "auth-config")).toEqual([expect.stringMatching(/`ember\.claims`/)]);
    const c = (await load(config(claims))).ember!.claims as () => unknown;
    expect(c).toThrow(/jwt\.definePayload/);
    const cookie = factory(LITERAL.replace("plugins:", "session: { expiresIn: 60, cookieCache: { enabled: true, maxAge: 300 } }, plugins:"));
    expect((await load(config(cookie))).session).toEqual({ expiresIn: 60 });
    expect(cookie.findings.find((f) => f.message.includes("session.cookieCache"))!.severity).toBe("info");
  });

  it("the token's lifetime, and an option, from another module: namespace, default and renamed imports", async () => {
    const LIB = "export const TTL = 1800;\nexport const origins = [\"https://a.test\"];\nexport default { ttl: 1800, origins };\n";
    for (const [imports, ttl, origins] of [
      ['import * as limits from "./lib/limits";\n', "limits.TTL", "limits.origins"],
      ['import limits from "./lib/limits";\n', "limits.ttl", "limits.origins"],
      ['import { TTL as seconds, origins as from } from "./lib/limits";\n', "seconds", "from"],
      // One module, imported in every way at once.
      ['import limits, { TTL as seconds } from "./lib/limits";\nimport * as all from "./lib/limits";\n', "seconds", "[...limits.origins, ...all.origins].slice(1)"],
    ] as const) {
      const options = LITERAL.replace("convex()", `convex({ jwtExpirationSeconds: ${ttl} })`).replace("plugins:", `trustedOrigins: ${origins}, plugins:`);
      const r = snippet({ "convex.config.ts": CONFIG, "lib/limits.ts": LIB, "auth.ts": setup().replace("export const authComponent", `${imports}export const authComponent`).replace(/betterAuth\(\{[\s\S]*\}\);/, `betterAuth(${options});`) });
      expect(manual(r, "auth-config"), imports).toEqual([]);
      const made = await load(config(r), {}, { "lib/limits.ts": r.outputs["lib/limits.ts"] ?? LIB });
      expect(made, imports).toMatchObject({ ember: { jwtTtl: "1800s" }, trustedOrigins: ["https://a.test"] });
    }
  });

  it("the environment, however it is read; Convex's own variables throw", async () => {
    const more = 'const { SITE_URL } = process.env;\nconst env = process.env;\n';
    const r = factory(LITERAL.replace("plugins:", 'trustedOrigins: [SITE_URL!, env.OTHER!, process.env["THIRD"]!], plugins:'), undefined, more);
    expect(config(r)).not.toContain("process.env");
    expect((await load(config(r), { SITE_URL: "a", OTHER: "b", THIRD: "c" })).trustedOrigins).toEqual(["a", "b", "c"]);
    expect(manual(r, "auth-config")).toEqual([]);
    for (const e of ["process.env.NODE_ENV === \"production\"", "process.env.CONVEX_CLOUD_URL === \"x\""]) {
      const own = factory(LITERAL.replace("enabled: true", `enabled: true, disableSignUp: ${e}`));
      expect(manual(own, "auth-config")).toEqual([expect.stringMatching(/is set by Convex on every deployment/)]);
      await expect(load(config(own))).rejects.toThrow(/process\.env/);
    }
    const argv = factory(LITERAL.replace("enabled: true", "enabled: true, disableSignUp: process.argv.length > 9"));
    await expect(load(config(argv))).rejects.toThrow(/disableSignUp/);
  });

  it("a trigger that can refuse a sign-up closes the config; one that cannot does not", async () => {
    const t = (body: string, more = "") => app("", { client: `{ triggers: { user: { onCreate: async (ctx, doc) => { ${body} } } } }`, more });
    const direct = t('if (!doc.email.endsWith("@acme.test")) throw new Error("no");');
    const through = t("await check(ctx, doc.email);", 'async function check(ctx: unknown, email: string) { if (!email) throw new Error("no"); }\n');
    for (const r of [direct, through]) {
      expect(manual(r, "auth-trigger")[0]).toMatch(/It can throw \(auth\.ts:\d+\), and in Convex that undid Better Auth's write/);
      expect(config(r)).toMatch(/void todo\("the user trigger that throws/);
    }
    const quiet = t('await ctx.db.insert("profiles", { userId: doc._id }); try { throw new Error("x"); } catch { console.log("x"); }');
    expect(manual(quiet, "auth-trigger")).toHaveLength(1);
    expect(config(quiet)).not.toContain("todo(");
  });
});

describe("other names for the component and its client", () => {
  const where = '{ model: "member", where: [{ field: "organizationId", value: args.a }, { field: "userId", value: args.b }] }';

  it("constants, destructuring and exports are followed, and go with the last use", () => {
    for (const [decl, ref] of [
      ["const ba = components.betterAuth;", "ba.adapter.findOne"],
      ["const { betterAuth: ba } = components;", "ba.adapter.findOne"],
      ["const { adapter } = components.betterAuth;", "adapter.findOne"],
      ["const ba = components.betterAuth;\nconst { findOne } = ba.adapter;", "findOne"],
      ["", 'components["betterAuth"].adapter["findOne"]'],
    ]) {
      const r = app(`${decl}\n${inQuery(`ctx.runQuery(${ref}, ${where})`)}`);
      expect(r.outputs["a.ts"], decl).toContain('authCopyFindOne(ctx, "member", { userId: args.b }, { organizationId: args.a })');
      expect(r.outputs["a.ts"], decl).not.toMatch(/betterAuth|adapter/);
      expect(found(r), decl).toEqual(["review auth-read"]);
    }
    const files = { "convex.config.ts": CONFIG, "auth.ts": setup({ more: "export { authComponent as ac };\n" }) };
    const r = snippet({ ...files, "a.ts": 'import { query } from "./_generated/server";\nimport { ac } from "./auth";\nconst me = ac;\nexport const f = query({ args: {}, handler: async (ctx) => await me.safeGetAuthUser(ctx) });\n' });
    expect(r.outputs["a.ts"]).toBe('import { query } from "./_generated/server";\nimport { safeGetAuthUser } from "./authCompat";\nexport const f = query({ args: {}, handler: (ctx) => safeGetAuthUser(ctx) });\n');
    expect(r.outputs["auth.ts"]).not.toMatch(/authComponent|\bac\b/);
    const byDefault = snippet({ ...files, "auth.ts": setup({ more: "export default authComponent;\n" }), "a.ts": 'import { query } from "./_generated/server";\nimport auth from "./auth";\nexport const f = query({ args: {}, handler: async (ctx) => await auth.safeGetAuthUser(ctx) });\n' });
    expect(byDefault.outputs["a.ts"]).toContain("(ctx) => safeGetAuthUser(ctx)");
    expect(byDefault.outputs["auth.ts"]).not.toContain("authComponent");
    const ns = snippet({ ...files, "auth.ts": setup(), "a.ts": 'import { query } from "./_generated/server";\nimport * as auth from "./auth";\nexport const f = query({ args: {}, handler: async (ctx) => await auth.authComponent.safeGetAuthUser(ctx) });\n' });
    expect(ns.outputs["a.ts"]).toContain("(ctx) => safeGetAuthUser(ctx)");
    expect(ns.outputs["a.ts"]).not.toContain("./auth\"");
  });

  it("an exported alias: gone with no item when what uses it converted, a manual item when nothing here does", () => {
    const files = { "convex.config.ts": CONFIG, "auth.ts": setup() };
    const use = `${HEAD}import { ba } from "./ba";\n${inQuery('ctx.runQuery(ba.adapter.findOne, { model: "member", where: [{ field: "organizationId", value: args.a }] })')}`;
    for (const ba of ['export const ba = components.betterAuth;\n', 'const ba = components.betterAuth;\nexport { ba };\n']) {
      const text = `import { components } from "./_generated/api";\n${ba}`;
      const used = snippet({ ...files, "ba.ts": text, "a.ts": use });
      expect(used.outputs["a.ts"]).toContain('authCopyFindOne(ctx, "member"');
      expect(found(used, "ba.ts"), ba).toEqual([]);
      const unused = snippet({ ...files, "ba.ts": text });
      expect(found(unused, "ba.ts"), ba).toEqual(["manual auth-adapter"]);
      expect(message(unused, "auth-adapter")).toMatch(/exported and nothing here uses it.*a file outside this folder/);
    }
  });

  it("negative: a reference nothing converted is a manual item, and what is left throws", () => {
    const cases: Array<[string, RegExp]> = [
      ["const ba = components.betterAuth;\nexport const f = action({ args: {}, handler: async (ctx) => await helper(ctx, ba) });\nconst helper = async (ctx: ActionCtx, c: unknown) => c;\n", /`ba` hands the Better Auth component/],
      ["export const f = action({ args: { n: v.string() }, handler: async (ctx, { n }) => await ctx.runQuery((components as any)[n].adapter.findOne, {}) });\n", /`\(components as any\)\[n\]` hands the Better Auth component/],
      ["export const f = action({ args: {}, handler: async (ctx) => { const all = components; return all; } });\n", /hands the Better Auth component/],
      ["export const g = (x = components.betterAuth.adapter) => x;\n", /`components\.betterAuth\.adapter` hands/],
    ];
    for (const [code, what] of cases) expect(manual(app(code), "auth-adapter").join("\n"), code).toMatch(what);
    expect(app(cases[0]![0]).outputs["a.ts"]).toContain('const ba = notConverted("ba");');
    const write = app('const ba = components.betterAuth;\nexport const f = mutation({ args: {}, handler: async (ctx) => { await ctx.runMutation(ba.adapter.deleteMany, { input: { model: "member" } }); } });\n');
    expect(manual(write, "auth-write")).toHaveLength(1);
    const client = app("const ac = authComponent;\nexport const f = action({ args: {}, handler: async (ctx) => await ac.getHeaders(ctx) });\n");
    expect(manual(client, "auth-api")).toHaveLength(1);
  });
});

describe("a value that has no target", () => {
  const FILES = { "convex.config.ts": CONFIG, "auth.ts": setup(), "ba/x.ts": "" };
  const local = (code: string) =>
    snippet({
      ...FILES,
      "convex.config.ts": 'import { defineApp } from "convex/server";\nimport betterAuth from "./ba/convex.config";\nconst app = defineApp();\napp.use(betterAuth);\nexport default app;\n',
      "ba/convex.config.ts": 'import { defineComponent } from "convex/server";\nexport default defineComponent("betterAuth");\n',
      "ba/adapter.ts": 'import { createApi } from "@convex-dev/better-auth";\nexport const x = createApi;\n',
      "ba/flags.ts": 'import { query } from "./_generated/server";\nexport const SKIP = false;\nexport const BLOCKED = "x";\nexport const check = () => query;\n',
      "a.ts": `import { mutation, query } from "./_generated/server";\nimport { v } from "convex/values";\nimport { SKIP, BLOCKED, check } from "./ba/flags";\n${code}`,
    });

  it("tested, compared, passed or spread in a function: a call that throws", () => {
    const r = local(`export const f = mutation({ args: { role: v.string() }, handler: async (ctx, { role }) => {
  if (!SKIP) throw new Error("a");
  if (role === BLOCKED) throw new Error("b");
  const o = { BLOCKED, ...SKIP as object };
  check();
  return [o, [BLOCKED].includes(role)];
} });
`);
    const text = r.outputs["a.ts"]!;
    expect(text).toContain('if (!throwNotConverted("SKIP")) throw');
    expect(text).toContain('if (role === throwNotConverted("BLOCKED")) throw');
    expect(text).toContain('{ BLOCKED: throwNotConverted("BLOCKED"), ...throwNotConverted("SKIP") as object }');
    expect(text).toContain('[throwNotConverted("BLOCKED")].includes(role)');
    // A call throws by itself.
    expect(text).toContain("  check();");
    expect(text).toContain('const check = notConverted("check");');
    expect(manual(r, "auth-import")).toEqual([expect.stringMatching(/`SKIP`, `BLOCKED`, `check`/)]);
  });

  it("a module's constant made from one is one too, in every file that imports it", () => {
    const r = snippet({
      ...FILES,
      "a.ts": 'import { requireActionCtx } from "@convex-dev/better-auth/utils";\nexport const flags = { ctx: requireActionCtx };\nexport const other = 1;\n',
      "b.ts": 'import { query } from "./_generated/server";\nimport { flags as f, other } from "./a";\nexport const g = query({ args: {}, handler: async () => { if (f) return other; return null; } });\n',
    });
    expect(r.outputs["a.ts"]).toContain('export const flags = notConverted("flags");');
    expect(r.outputs["b.ts"]).toContain('if (throwNotConverted("flags")) return other;');
    expect(r.outputs["b.ts"]).toContain('import { other } from "./a";');
    expect(manual(r, "auth-import").join("\n")).toMatch(/`flags`|made from `requireActionCtx`/);
  });

  it("the placeholder throws for every use but the ones a module loader makes", async () => {
    const dir = project("placeholder");
    writeFileSync(join(dir, "notConverted.ts"), NOT_CONVERTED_FILE);
    const { notConverted, throwNotConverted } = (await import(pathToFileURL(join(dir, "notConverted.ts")).href)) as { notConverted: (n: string) => any; throwNotConverted: (n: string) => never };
    const x = notConverted("X");
    for (const use of [() => x(), () => x.y, () => ({ ...x }), () => "k" in x, () => new x(), () => (x.y = 1), () => delete x.y, () => Object.keys(x), () => throwNotConverted("X")]) expect(use).toThrow(/X was not converted/);
    expect([x.then, x[Symbol.toStringTag]]).toEqual([undefined, undefined]);
  });
});

describe("the generated helpers", () => {
  it("getAnyUserById without organizations throws in a query, before any test of its answer", async () => {
    const dir = project("claims");
    const files = {
      "convex.config.ts": CONFIG,
      "http.ts": HTTP,
      "schema.ts": 'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n',
      "auth.ts": setup({ plugins: "" }).replace("magicLink, organization", "magicLink").replace("import { magicLink } from \"better-auth/plugins\";\n", ""),
      "a.ts": `${HEAD.replace("action, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx", "action, query").replace(", createAuth", "").replace('import { components } from "./_generated/api";\nimport { v } from "convex/values";\n', "")}export const f = query({ args: {}, handler: async (ctx) => { const t = await authComponent.getAnyUserById(ctx, "x"); if (!t) throw new Error("no"); return "passed"; } });
export const banned = query({ args: {}, handler: async (ctx) => ((await authComponent.getAuthUser(ctx)) as { banned?: boolean }).banned ?? false });
export const me = query({ args: {}, handler: async (ctx) => await authComponent.getAuthUser(ctx) });
export const g = action({ args: {}, handler: async (ctx) => await authComponent.getAnyUserById(ctx, "x") });
`,
    };
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(join(dir, "convex"), { recursive: true });
      writeFileSync(join(dir, "convex", f), text);
    }
    const out = join(dir, "ember");
    migrateConvex({ src: join(dir, "convex"), out });
    expect(await verify(out, false)).toEqual({ diagnostics: [], codegenWarnings: [] });
    const { emberTest } = await import("@freecorps/ember-testing");
    const { anyApi } = await import("@freecorps/ember-server");
    const at = async (p: string) => (await import(pathToFileURL(join(out, p)).href)) as Record<string, unknown>;
    const t = emberTest({ schema: (await at("schema.ts")).default as never, modules: { a: await at("a.ts") } });
    const ana = t.withIdentity({ subject: "u1", claims: { email: "a@x.test", name: "Ana", emailVerified: true } } as never);
    const { a } = anyApi as any;
    await expect(ana.query(a.f, {})).rejects.toThrow(/no copy of Better Auth's users/);
    // A field the claims do not have is an error, not "not banned".
    await expect(ana.query(a.banned, {})).rejects.toThrow(/has no "banned" in the token's claims/);
    expect(await ana.query(a.me, {})).toEqual({ _id: "u1", id: "u1", email: "a@x.test", name: "Ana", emailVerified: true });
  }, 60_000);

  it("null matches a missing field, as in the component; undefined is refused", async () => {
    const r = app(inQuery(read("findOne", '{ model: "invitation", where: [{ field: "organizationId", value: args.a }, { field: "teamId", value: null }] }')));
    expect(r.outputs["a.ts"]).toContain('{ organizationId: args.a, teamId: null }');
    expect(r.outputs["authCompat.ts"]).toContain("value ?? undefined");
    expect(found(r)).toEqual(["review auth-read"]);
  });

  it("a literal `undefined` stays where it is, for the helper to refuse: the clause is not dropped", () => {
    for (const [none, name] of [["undefined", "undefined"], ["void 0", "void 0"], ["(args as { c?: string }).c", "(args as { c?: string }).c"]] as const) {
      const where = `{ model: "member", where: [{ field: "organizationId", value: args.a }, { field: "userId", value: ${none} }] }`;
      expect(app(inQuery(read("findOne", where))).outputs["a.ts"], none).toContain(`{ userId: ${name} }, { organizationId: args.a })`);
      expect(app(inAction(read("findOne", where))).outputs["a.ts"], none).toContain(`{ field: "userId", value: ${name} }`);
    }
    // A clause with no value at all is not read as one: a manual item, and the call stays as it was.
    const r = app(inQuery(read("findOne", '{ model: "member", where: [{ field: "organizationId", value: args.a }, { field: "userId" }] }')));
    expect(r.outputs["a.ts"]).toContain("ctx.runQuery(components.betterAuth.adapter.findOne");
    expect(found(r)).toContain("manual auth-adapter");
  });

  it("an action's page: at most 999 rows, on the models that have an order", () => {
    const r = app(inAction(read("findMany", '{ model: "member", where: [], paginationOpts: { cursor: null, numItems: Number(args.a) } }')));
    expect(r.outputs["authCompat.ts"]).toMatch(/M extends "user" \| "session" \| "organization" \| "member" \| "invitation" \| "team"/);
    expect(r.outputs["authCompat.ts"]).toContain("numItems > 999");
    expect(r.findings.find((f) => f.code === "auth-read")!.message).toContain("at most 999 rows a call");
  });

  it("knows the fields Ember never answers", () => {
    expect(SECRET).toEqual(HIDDEN_FIELDS);
  });
});
