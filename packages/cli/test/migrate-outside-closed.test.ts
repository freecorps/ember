// `ember migrate convex` (#238, the review of #524): routes that Ember would serve with less of a check than the app did,
// packages of the workspace that reach Convex, and what a copied module does as it loads. Each case either says so and
// keeps the app from being deployed (a `todo()` in ember/auth.config.ts), or is exactly what the app had.
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkLibraries, migrateConvex, type MigrateOptions, type MigrateResult } from "../src/migrate/index.ts";
import { CONFIG, HTTP as ROUTES, project, ROOT } from "./better-auth-app.ts";

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

type Files = Record<string, string>;
let seq = 0;
/** Writes a project (paths from its root) and returns its folder. */
function write(files: Files, dir = project(`o${seq++}`)): string {
  for (const [f, text] of Object.entries({ "package.json": "{}", "convex/schema.ts": SCHEMA, ...files })) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
}
const convert = (files: Files, o: Partial<MigrateOptions> = {}): MigrateResult => migrateConvex({ src: join(write(files), "convex"), dryRun: true, ...o });
const of = (r: MigrateResult, code: string) => r.findings.filter((f) => f.code === code);
/** The findings but the ones that say a module was copied (`review`): what a copy no longer does is `manual`, and counts. */
const rest = (r: MigrateResult) => r.findings.filter((f) => f.severity !== "info" && !(f.severity === "review" && f.code === "outside-module")).map((f) => `${f.severity} ${f.code} ${f.file}:${f.line}`);
const copies = (r: MigrateResult) => r.files.filter((f) => f.from && f.status !== "skipped").map((f) => `${f.from} → ${f.file}`);

const SCHEMA = 'import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ notes: defineTable({ title: v.string(), owner: v.string() }).index("by_owner", ["owner"]) });\n';
const LIST = (from: string) => `import { query } from "./_generated/server";\nimport { v } from "convex/values";\nimport { notesOf } from "${from}";\nexport const list = query({ args: { owner: v.string() }, handler: async (ctx, args) => await notesOf(ctx, args.owner) });\n`;
const HELPER = (server: string) => `import type { QueryCtx } from "${server}";\nexport async function notesOf(ctx: QueryCtx, owner: string) {\n  return await ctx.db.query("notes").withIndex("by_owner", (q) => q.eq("owner", owner)).collect();\n}\n`;

describe("the review of #524", () => {
  const outside = (r: MigrateResult) => of(r, "outside-import").map((f) => `${f.severity} ${f.file}:${f.line}`);
  const HTTP = 'import { httpRouter } from "convex/server";\nimport { createAuth } from "./auth";\nimport { httpAction, type ActionCtx } from "./_generated/server";\nconst http = httpRouter();\n';
  const AUTH = 'import { createClient, type GenericCtx } from "@convex-dev/better-auth";\nimport { betterAuth } from "better-auth";\nimport { components } from "./_generated/api";\nimport type { DataModel } from "./_generated/dataModel";\nexport const authComponent = createClient<DataModel>(components.betterAuth);\nexport const createAuth = (ctx: GenericCtx<DataModel>) => betterAuth({ database: authComponent.adapter(ctx), emailAndPassword: { enabled: true } });\n';
  const routed = (body: string, auth = AUTH) => convert({ "convex/convex.config.ts": CONFIG, "convex/auth.ts": auth, "convex/http.ts": `${HTTP}${body}export default http;\n` });
  const closed = (r: MigrateResult) => r.outputs["auth.config.ts"]!.includes("void todo(");
  const both = (route: (method: string) => string) => ["GET", "POST"].map(route).join("");

  it.each([
    ["the instance is made with a check", 'const onlyInternal = async (ctx: ActionCtx, request: Request) => { if (!request.headers.get("x-key")) throw new Error("no"); return ctx; };\n', "async (ctx, request) => createAuth(await onlyInternal(ctx, request)).handler(request)"],
    ["a third parameter with a default", 'const check = (request: Request) => { if (!request.headers.get("x-key")) throw new Error("no"); return true; };\n', "async (ctx, request, ok = check(request)) => createAuth(ctx).handler(request)"],
    ["a default of the request", 'const check = (): Request => { throw new Error("no"); };\n', "async (ctx, request = check()) => createAuth(ctx).handler(request)"],
    ["a step that makes the ctx", "const only = async (ctx: ActionCtx) => ctx;\n", "async (ctx, request) => { const auth = createAuth(await only(ctx)); return auth.handler(request); }"],
  ])("2. a route is Better Auth's own handler only when nothing else is in it: %s", (_, before, handler) => {
    const r = routed(before + both((method) => `http.route({ pathPrefix: "/api/auth/", method: "${method}", handler: httpAction(${handler}) });\n`));
    expect(of(r, "auth-routes")).toEqual([]);
    expect(of(r, "reserved-route").map((f) => f.severity)).toEqual(["manual", "manual"]);
    expect(of(r, "reserved-route")[0]!.message).toMatch(/Better Auth answers there now.*`disabledPaths`/);
    expect(closed(r)).toBe(true);
  });
  it("2. nor when httpAction is the app's own, or the router refuses requests", () => {
    const plain = "async (ctx, request) => createAuth(ctx).handler(request)";
    const own = convert({ "convex/convex.config.ts": CONFIG, "convex/auth.ts": AUTH, "convex/guard.ts": 'import { httpAction as base } from "./_generated/server";\nexport const httpAction = (fn: any) => base(async (ctx, request) => (request.headers.get("x-key") ? fn(ctx, request) : new Response("no")));\n', "convex/http.ts": `${HTTP.replace("httpAction, type", "type").replace("const http", 'import { httpAction } from "./guard";\nconst http')}${both((m) => `http.route({ pathPrefix: "/api/auth/", method: "${m}", handler: httpAction(${plain}) });\n`)}export default http;\n` });
    expect([closed(own), of(own, "reserved-route").length]).toEqual([true, 2]);
    const cors = (settings: string) => routed(`import { corsRouter } from "convex-helpers/server/cors";\nconst cors = corsRouter(http, ${settings});\n${both((m) => `cors.route({ pathPrefix: "/api/auth/", method: "${m}", handler: httpAction(${plain}) });\n`)}`);
    expect(closed(cors('{ allowedOrigins: ["https://a.test"], enforceAllowOrigins: true }'))).toBe(true);
    expect(closed(cors('{ allowedOrigins: ["https://a.test"] }'))).toBe(false);
  });

  it("3. an app that routed only a part of Better Auth serves no more: `disabledPaths`, and a todo", () => {
    const route = (method: string, at: string) => `http.route({ ${at}, method: "${method}", handler: httpAction(async (ctx, request) => createAuth(ctx).handler(request)) });\n`;
    const some = routed(route("POST", 'path: "/api/auth/sign-in/email"') + route("GET", 'path: "/api/auth/get-session"'));
    expect(of(some, "auth-routes").map((f) => f.severity)).toEqual(["manual", "info"]);
    expect(of(some, "auth-routes")[0]!.message).toMatch(/`POST \/api\/auth\/sign-in\/email`, `GET \/api\/auth\/get-session`.*`disabledPaths/);
    expect(closed(some)).toBe(true);
    for (const body of [
      route("POST", 'pathPrefix: "/api/auth/"'), both((m) => route(m, 'pathPrefix: "/api/auth/sign-in/"')),
      // (Convex's router throws on a prefix without its last slash: no route of such an app ever answered.)
      both((m) => route(m, 'pathPrefix: "/api/auth"')),
    ]) expect(closed(routed(body)), body).toBe(true);
    // Under a `basePath` of the app's own, the same.
    expect(closed(routed(route("POST", 'path: "/auth/sign-in/email"'), AUTH.replace("betterAuth({", 'betterAuth({ basePath: "/auth",')))).toBe(true);
    // The whole of it, and what registerRoutes routes.
    expect(closed(routed(both((m) => route(m, 'pathPrefix: "/api/auth/"'))))).toBe(false);
    expect(closed(routed(`import { authComponent } from "./auth";\nauthComponent.registerRoutes(http, createAuth);\n${route("GET", 'path: "/api/auth/get-session"')}`))).toBe(false);
  });
  it("3. a guarded part of it: Better Auth answers there without the guard", () => {
    const r = routed(`import { authComponent } from "./auth";\nauthComponent.registerRoutes(http, createAuth);\nhttp.route({ pathPrefix: "/api/auth/admin/", method: "POST", handler: httpAction(async (ctx, request) => { if (!request.headers.get("x-key")) return new Response("no", { status: 403 }); return createAuth(ctx).handler(request); }) });\n`);
    expect(of(r, "reserved-route").map((f) => f.message)).toEqual([expect.stringMatching(/Better Auth answers there now, without what this endpoint checked: name the paths in `disabledPaths`/)]);
    expect(of(r, "reserved-route")[0]!.message).not.toContain("nothing answers");
    expect(closed(r)).toBe(true);
  });

  const backend = { "packages/backend/package.json": '{ "name": "@acme/backend", "main": "index.ts", "dependencies": { "convex": "1" } }', "packages/backend/index.ts": 'import { queryGeneric } from "convex/server";\nexport const authedQuery = (def: any) => queryGeneric(def);\n' };
  const user = { "package.json": '{ "name": "app", "dependencies": { "@acme/backend": "workspace:*" } }', "convex/notes.ts": 'import { authedQuery } from "@acme/backend";\nexport const secret = authedQuery({ args: {}, handler: async () => 1 });\n' };
  const link = (dir: string, at = "packages/backend") => {
    mkdirSync(join(dir, "node_modules", "@acme"), { recursive: true });
    symlinkSync(join(dir, at), join(dir, "node_modules", "@acme", "backend"));
    return migrateConvex({ src: join(dir, "convex"), dryRun: true });
  };
  it("6. a package of the workspace that reaches Convex is a manual item, whichever way it is imported", () => {
    const is = expect.stringMatching(/packages\/backend\/index(\.d)?\.ts belongs to another package or project and reaches Convex \(`(convex|\.\/query)/);
    const by = (r: MigrateResult) => of(r, "outside-import").map((f) => f.message);
    expect(by(link(write({ ...user, ...backend })))).toEqual([is]);
    expect(by(link(write({ ...user, ...backend, "packages/backend/index.ts": 'export * from "./query";\n', "packages/backend/query.ts": backend["packages/backend/index.ts"] })))).toEqual([is]);
    expect(by(link(write({ ...user, ...backend, "packages/backend/index.ts": 'import { ConvexError } from "convex/values";\nexport const authedQuery = (_: any): never => { throw new ConvexError("no"); };\n' })))).toEqual([is]);
    // Built: only its types are there, so what it depends on says it.
    expect(by(link(write({ ...user, "packages/backend/package.json": '{ "name": "@acme/backend", "types": "index.d.ts", "peerDependencies": { "convex": "1" } }', "packages/backend/index.d.ts": "export declare const authedQuery: (def: any) => any;\n" })))).toEqual([is]);
    expect(by(convert({ ...user, ...backend, "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@acme/backend": ["./packages/backend/index.ts"] } } }) }))).toEqual([is]);
    expect(by(convert({ ...user, ...backend, "convex/notes.ts": user["convex/notes.ts"].replace("@acme/backend", "../packages/backend") }))).toEqual([is]);
    // Not installed: nothing says what it is.
    expect(by(convert(user))).toEqual([expect.stringMatching(/no file has that name/)]);
  });
  it("6. negative: a plain package of the workspace, and one from npm, keep their name with nothing to say", () => {
    const plain = link(write({ ...user, "packages/backend/package.json": '{ "name": "@acme/backend", "main": "index.ts" }', "packages/backend/index.ts": "export const authedQuery = (x: unknown) => x;\n" }));
    expect(outside(plain)).toEqual([]);
    expect(plain.outputs["notes.ts"] ?? "").not.toContain("packages/backend");
    expect(outside(convert({ "package.json": '{ "dependencies": { "@acme/backend": "^1.0.0" } }', "convex/notes.ts": user["convex/notes.ts"] }))).toEqual([]);
    // An example inside the repository of a Convex component: the component is a component there too, installed or not.
    const component = { "package.json": '{ "dependencies": { "@convex-dev/better-auth": "workspace:*" } }', "tsconfig.json": '{ "compilerOptions": { "baseUrl": "." } }', "convex/notes.ts": 'import { requireActionCtx } from "@convex-dev/better-auth/utils";\nexport const x = requireActionCtx;\n' };
    expect(outside(convert(component))).toEqual([]);
  });

  it("9. a .cts module that reaches Convex is converted like the others; a .cjs one is a manual item", () => {
    const r = convert({ "convex/a.ts": LIST("../lib/a.cjs"), "lib/a.cts": HELPER("../convex/_generated/server") });
    expect(copies(r)).toEqual(["../lib/a.cts → _server/lib/a.cts"]);
    expect(r.outputs["_server/lib/a.cts"]).not.toContain("async");
    expect(outside(convert({ "convex/a.ts": 'export { list } from "../lib/a.cjs";\n', "lib/a.cjs": 'const { query } = require("../lib/b.js");\nexports.list = query;\n', "lib/b.js": 'export { query } from "../convex/_generated/server";\n' })).length).toBeGreaterThan(0);
  });
  it("10. a *.config.ts that a function imports is a module like the others", () => {
    const r = convert({ "convex/a.ts": LIST("./lib/access.config"), "convex/lib/access.config.ts": 'export { notesOf } from "../../lib/a";\n', "lib/a.ts": HELPER("../convex/_generated/server") });
    expect(copies(r)).toEqual(["../lib/a.ts → _server/lib/a.ts"]);
    expect(r.outputs["lib/access.config.ts"]).toContain('from "../_server/lib/a"');
  });
  it("11. a library that only plain code outside the folder imports blocks --strict too", () => {
    const dir = write({ "convex/a.ts": 'import { query } from "./_generated/server";\nimport { thumb } from "../lib/img";\nexport const f = query({ args: {}, handler: async () => String(thumb) });\n', "lib/img.ts": 'import sharp from "sharp";\nexport const thumb = sharp;\n' });
    expect(checkLibraries(join(dir, "convex")).blocking.map((f) => [f.module, f.files])).toEqual([["sharp", ["../lib/img.ts"]]]);
  });

  const OUT = {
    "convex/convex.config.ts": CONFIG,
    "convex/auth.ts": 'export { createAuth, authComponent } from "../backend/auth";\n',
    "convex/http.ts": ROUTES,
    "shared/settings.ts": "export const settings = { enabled: true, disableSignUp: false };\nexport const closeSignUp = () => { settings.disableSignUp = true; };\n",
  };
  const outer = (imports: string, statement: string, options: string) => `${AUTH.split("\n").slice(0, 2).join("\n")}\nimport { components } from "../convex/_generated/api";\nimport type { DataModel } from "../convex/_generated/dataModel";\n${imports}export const authComponent = createClient<DataModel>(components.betterAuth);\n${statement}export const createAuth = (ctx: GenericCtx<DataModel>) => betterAuth({ database: authComponent.adapter(ctx), ${options} });\n`;
  it("1. what a copy does as it loads is lost when nothing imports it: a manual item, and a todo", () => {
    const called = convert({ ...OUT, "backend/auth.ts": outer('import { closeSignUp, settings } from "../shared/settings";\n', "closeSignUp();\n", "emailAndPassword: settings") });
    expect(closed(called)).toBe(true);
    expect(rest(called)).toEqual(["manual outside-module ../backend/auth.ts:7", "manual auth-config ../backend/auth.ts:8"]);
    const RULES = { "shared/checks.ts": "export const checks: Array<(email: string) => void> = [];\nexport const run = (email: string) => { for (const c of checks) c(email); };\n", "shared/rules.ts": 'import { checks } from "./checks";\nchecks.push((email) => { if (!email.endsWith("@a.test")) throw new Error("no"); });\n' };
    const hooks = "emailAndPassword: { enabled: true }, databaseHooks: { user: { create: { before: async (user) => { run(user.email); } } } }";
    const imported = convert({ ...OUT, ...RULES, "backend/auth.ts": outer('import "../shared/rules";\nimport { run } from "../shared/checks";\n', "", hooks) });
    expect(closed(imported)).toBe(true);
    expect(of(imported, "outside-module").map((f) => `${f.severity} ${f.file}:${f.line}`)).toEqual(["review ../backend/auth.ts:1", "manual ../shared/rules.ts:2"]);
    expect(of(imported, "outside-module").find((f) => f.severity === "manual")!.message).toMatch(/^`checks\.push\(.*\(line 2\): what this module does as it loads/);
    expect(of(imported, "outside-module").find((f) => f.severity === "review")!.message).toContain("which nothing in the converted app imports");
    // Something else still loads it: it runs, and the message is as before.
    const used = convert({ ...OUT, "backend/auth.ts": `${outer("", "console.info(\"loading\");\n", "emailAndPassword: { enabled: true }")}export const LIMIT = 3;\n`, "convex/b.ts": 'export { LIMIT } from "../backend/auth";\n' });
    expect(closed(used)).toBe(false);
    expect(of(used, "outside-module").map((f) => f.message)).toEqual([expect.stringContaining("which the converted functions import")]);
  });

  const RULE = "registry.register((email) => { if (!email.endsWith(\"@a.test\")) throw new ConvexError(\"no\"); });\n";
  const PACKAGE = 'import { registry } from "acme-rules";\nimport { ConvexError } from "convex/values";\n';
  const CHECKED = "databaseHooks: { user: { create: { before: async (user) => { registry.check(user.email); } } } }";
  it("14. what a module that Ember does not load did as it loaded: by any chain of imports, judged as it was written", () => {
    const lib = AUTH.replaceAll("./_generated", "../_generated").replace("emailAndPassword: { enabled: true }", CHECKED).replace("import { betterAuth", 'import { registry } from "acme-rules";\nimport { betterAuth');
    const app = (more: Files, auth = lib) => convert({ "convex/convex.config.ts": CONFIG, "convex/http.ts": ROUTES, "convex/auth.ts": 'export { authComponent, createAuth } from "./_lib/auth";\n', "convex/_lib/auth.ts": auth, ...more });
    const at = (r: MigrateResult) => r.findings.filter((f) => f.severity === "manual" && /as it loads/.test(f.message)).map((f) => `${f.file}:${f.line}`);
    const rules = { "convex/_lib/rules.ts": `${PACKAGE}${RULE}export const RULES = 1;\n` };
    // Imported for nothing, for a name, through a module between, and in the module itself.
    for (const [more, auth, where] of [
      [rules, `import "./rules";\n${lib}`, "_lib/rules.ts:3"],
      [rules, `import { RULES } from "./rules";\n${lib}export const n = RULES;\n`, "_lib/rules.ts:3"],
      [{ ...rules, "convex/_lib/more.ts": 'export { RULES } from "./rules";\n' }, `import { RULES } from "./more";\n${lib}export const n = () => RULES;\n`, "_lib/rules.ts:3"],
      [{}, `import { ConvexError } from "convex/values";\n${lib}${RULE}`, "_lib/auth.ts:9"],
      [{ ...rules, "convex/auth.test.ts": 'import "./_lib/rules";\n' }, `import "./rules";\n${lib}`, "_lib/rules.ts:3"],
    ] as Array<[Files, string, string]>) {
      const r = app(more, auth);
      expect([at(r), closed(r)], auth).toEqual([[where], true]);
    }
    // What only builds a value, or only logs, is nothing to lose; what tells the package something is.
    const lost = (text: string) => at(app({ "convex/_lib/rules.ts": text }, `import "./rules";\n${lib}`));
    const Z = 'import { z } from "zod";\nimport { v } from "convex/values";\nexport const Email = z.string().email().refine((x) => x.length > 3);\nexport const id = v.string();\n';
    expect(lost(`${Z}console.log("rules");\n`)).toEqual([]);
    expect(lost(`${Z}z.setErrorMap(() => ({ message: "no" }));\n`)).toEqual(["_lib/rules.ts:5"]);
    expect(lost(`${Z}export const one = Email.parse("x");\n`)).toEqual(["_lib/rules.ts:5"]);
    expect(lost(`${Z}if (process.env.OPEN) console.log("rules");\n`)).toEqual(["_lib/rules.ts:5"]);
    expect(lost(`${Z}console.log(checks.push(1));\ndeclare const checks: number[];\n`)).toEqual(["_lib/rules.ts:5"]);
    // Loaded all the same: by a function's module, or because its name is one Ember loads.
    expect(at(app({ ...rules, "convex/list.ts": 'import "./_lib/rules";\nimport { query } from "./_generated/server";\nexport const list = query({ args: {}, handler: async () => 1 });\n' }, `import "./rules";\n${lib}`))).toEqual([]);
    expect(at(app({ "convex/rules.ts": rules["convex/_lib/rules.ts"] }, `import "../rules";\n${lib}`))).toEqual([]);
    // A module of actions alone loads when one of them runs, which may be never.
    expect(at(app({ "convex/rules.ts": `${rules["convex/_lib/rules.ts"]}import { action } from "./_generated/server";\nexport const ping = action({ args: {}, handler: async () => 1 });\n` }, `import "../rules";\n${lib}`))).toEqual(["rules.ts:3"]);
  });
  it("14b. the other way round: what a module that only Ember loads does to a package the options use", () => {
    const lib = AUTH.replace("emailAndPassword: { enabled: true }", CHECKED).replace("import { betterAuth", 'import { registry } from "acme-rules";\nimport { betterAuth');
    const app = (more: Files) => convert({ "convex/convex.config.ts": CONFIG, "convex/http.ts": ROUTES, "convex/auth.ts": lib, ...more });
    const at = (r: MigrateResult) => r.findings.filter((f) => f.severity === "manual" && /did not load with Better Auth/.test(f.message)).map((f) => `${f.file}:${f.line}`);
    const LIST = 'import { query } from "./_generated/server";\nexport const list = query({ args: {}, handler: async () => 1 });\n';
    const open = 'import { registry } from "acme-rules";\nregistry.clear();\n';
    const direct = app({ "convex/list.ts": `${open}${LIST}` });
    expect([at(direct), closed(direct)]).toEqual([["list.ts:2"], true]);
    // Through a module of the app's that does it for this one.
    const through = app({ "convex/lib/open.ts": 'import { registry } from "acme-rules";\nexport const open = () => registry.clear();\n', "convex/list.ts": `import { open } from "./lib/open";\nopen();\n${LIST}` });
    expect([at(through), closed(through)]).toEqual([["list.ts:2"], true]);
    // Nothing done as it loads, another package, and a module that Convex loaded with http.ts too.
    for (const more of [
      { "convex/list.ts": 'import { registry } from "acme-rules";\nimport { query } from "./_generated/server";\nexport const list = query({ args: {}, handler: async () => registry.size });\n' },
      { "convex/list.ts": `import { start } from "acme-metrics";\nstart();\n${LIST}` },
      { "convex/list.ts": `${open}${LIST}`, "convex/http.ts": `import "./list";\n${ROUTES}` },
    ] as Files[]) {
      const r = app(more);
      expect([at(r), closed(r)], JSON.stringify(more)).toEqual([[], false]);
    }
  });
  it("15. a route of Better Auth's that the app made only sometimes, or never", () => {
    const route = (m: string) => `http.route({ pathPrefix: "/api/auth/", method: "${m}", handler: httpAction(async (ctx, request) => createAuth(ctx).handler(request)) });\n`;
    const register = "authComponent.registerRoutes(http, createAuth);";
    const client = 'import { authComponent } from "./auth";\n';
    // A loop over one method is a part of it, as a route for one method is.
    const get = routed('for (const method of ["GET"] as const) http.route({ pathPrefix: "/api/auth/", method, handler: httpAction(async (ctx, request) => createAuth(ctx).handler(request)) });\n');
    expect([of(get, "auth-routes").some((f) => f.severity === "manual" && /routed only part/.test(f.message)), closed(get)]).toEqual([true, true]);
    for (const body of [
      `for (const method of ["GET", "POST"] as const) { if (process.env.OPEN) continue; ${route("POST")} }\n`,
      `const methods = process.env.OPEN ? (["GET", "POST"] as const) : [];\nfor (const method of methods) http.route({ pathPrefix: "/api/auth/", method, handler: httpAction(async (ctx, request) => createAuth(ctx).handler(request)) });\n`,
      ...[
        '["GET", "POST"].forEach((method) => { if (process.env.OPEN) return; ROUTE; });',
        '["GET", "POST"].forEach((method) => process.env.OPEN && ROUTE);',
        '["GET", "POST"].forEach(async (method) => { await null; ROUTE; });',
        '["GET", "POST"].filter(() => process.env.OPEN).forEach((method) => ROUTE);',
        '["GET", "POST"].some((method) => ROUTE);',
        '(process.env.OPEN ? ["GET", "POST"] : []).forEach((method) => ROUTE);',
        'if (process.env.OPEN) ["GET", "POST"].forEach((method) => ROUTE);',
        'export const open = () => ["GET", "POST"].forEach((method) => ROUTE);',
      ].map((x) => `${x.replace("ROUTE", 'http.route({ pathPrefix: "/api/auth/", method: method as "GET", handler: httpAction(async (ctx, request) => createAuth(ctx).handler(request)) })')}\n`),
      `if (process.env.OPEN === "1") {\n${both(route)}}\n`,
      `try {\n${both(route)}} catch {}\n`,
      `export const open = () => {\n${both(route)}};\n`,
      `${client}if (process.env.OPEN) ${register}\n`,
      `${client}const other = httpRouter();\nauthComponent.registerRoutes(other, createAuth);\n`,
    ]) {
      const r = routed(body);
      expect(of(r, "auth-routes").some((f) => f.severity === "manual" && /not a plain statement of http\.ts/.test(f.message)), body).toBe(true);
      expect(closed(r), body).toBe(true);
    }
    const none = routed("");
    expect(of(none, "auth-routes").map((f) => f.severity)).toEqual(["manual"]);
    expect(of(none, "auth-routes")[0]!.message).toMatch(/no route for it was found.*`disabledPaths`/);
    expect(closed(none)).toBe(true);
    expect(closed(routed(both(route)))).toBe(false);
  });

  it("13. a table with a name of Better Auth's, in a schema that another module has or that a function returns", () => {
    const TABLES = 'import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\n';
    const names = (more: Record<string, string>) => of(convert({ "convex/convex.config.ts": CONFIG, "convex/auth.ts": AUTH, ...more }), "reserved-table").map((f) => `${f.file}:${f.line}`);
    expect(names({ "convex/schema.ts": 'export { default } from "../backend/schema";\n', "backend/schema.ts": `${TABLES}export default defineSchema({\n  member: defineTable({ a: v.string() }),\n});\n` })).toEqual(["../backend/schema.ts:4"]);
    expect(names({ "convex/schema.ts": `${TABLES}const billing = () => ({\n  subscription: defineTable({ a: v.string() }),\n});\nexport default defineSchema({ ...billing() });\n` })).toEqual(["schema.ts:4"]);
  });
});
