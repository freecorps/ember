// `ember migrate convex` on Better Auth (#238): one property over generated apps, in place of a list of cases. An app is how
// one option is built × what else touches it × which module does that and how it is loaded × how the options get to Better
// Auth × how the route is made. What the converted app gives Better Auth is what the original gave it, or the app is closed: a
// manual item, and a `todo()` that makes `ember deploy` refuse.
//
// Both apps run for real. The original's modules run as Convex loads them for a request to /api/auth: http.ts and what it
// imports. The converted ones run as Ember's Worker does: what `discover()` finds, then ember/auth.config.ts.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { defineAuth, resolveAuthConfig, todo } from "@freecorps/ember-auth";
import * as server from "@freecorps/ember-server";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import { migrateConvex } from "../src/migrate/index.ts";
import { isDiscovered } from "../src/modules.ts";
import { CONFIG, project, ROOT } from "./better-auth-app.ts";

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

type Files = Record<string, string>;
type Options = Record<string, unknown>;
type Hook = (user: { email: string }) => unknown;

/** Runs modules (paths from the project's root) with stand-ins for the packages; `given`: what `betterAuth()` was last given. */
function runner(files: Files, env: Record<string, string>) {
  const cache = new Map<string, { exports: Record<string, unknown> }>();
  const at: { given?: Options; routes: Array<(http: unknown) => void> } = { routes: [] };
  const rules: Array<(email: string) => void> = [];
  const plugin = (id: string) => (options?: unknown) => ({ id, options });
  const define = (d: unknown) => d;
  const mail = { off: false };
  const lib: Record<string, unknown> = {
    createClient: () => ({ adapter: () => ({}), registerRoutes: (http: { routes: unknown[] }, create: () => unknown) => void http.routes.push(create) }),
    betterAuth: (o: Options) => ((at.given = o), { api: {}, options: o, handler: () => null }),
    convex: plugin("convex"), organization: plugin("organization"),
    httpRouter: () => {
      const routes: unknown[] = [];
      return { routes, route: (r: { handler: unknown }) => void routes.push(r.handler) };
    },
    httpAction: (f: (ctx: unknown, request: unknown) => unknown) => (ctx: unknown) => f(ctx, {}),
    addRule: (r: (email: string) => void) => rules.push(r), checkRules: (email: string) => { for (const r of rules) r(email); },
    // A client that keeps what the package was told before it was made.
    Client: class { off = mail.off; send() { return !this.off; } }, configure: () => { mail.off = true; },
    ConvexError: class extends Error {}, query: define, action: define, defineAuth, todo, components: {}, defu: (a: object, b: object) => ({ ...b, ...a }),
  };
  const load = (file: string): Record<string, unknown> => {
    const known = cache.get(file);
    if (known) return known.exports;
    const module = { exports: {} as Record<string, unknown> };
    cache.set(file, module);
    const js = ts.transpileModule(files[file]!, { fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
    const require = (spec: string): unknown => {
      if (spec === "@freecorps/ember-server") return server;
      if (!spec.startsWith(".") || spec.includes("_generated")) return lib;
      const to = posix.join(posix.dirname(file), spec);
      const found = [to, `${to}.ts`].find((f) => files[f] !== undefined);
      if (!found) throw new Error(`${file} imports ${spec}, which is not there`);
      return load(found);
    };
    new Function("exports", "require", "module", "process", js)(module.exports, require, module, { env });
    return module.exports;
  };
  return { load, at };
}

/** What a set of options lets in: who may sign up, and the values themselves. */
function meaning(o: Options | undefined) {
  if (!o) return { served: false };
  const hook = (o.databaseHooks as { user?: { create?: { before?: Hook } } } | undefined)?.user?.create?.before;
  const lets = (email: string) => {
    try {
      hook?.({ email });
      return true;
    } catch {
      return false;
    }
  };
  return { served: true, emailAndPassword: structuredClone(o.emailAndPassword), trustedOrigins: structuredClone(o.trustedOrigins), good: lets("x@a.test"), evil: lets("x@evil.test"), sends: (o.emailVerification as { sendVerificationEmail?: () => unknown } | undefined)?.sendVerificationEmail?.() };
}

// ------------------------------------------------------------------------------------------------------- the shapes

/** How the option is built; `base` is what the touches reach for. */
const BUILT: Record<string, string> = {
  literal: "export const base = { enabled: true, disableSignUp: false, list: [\"https://a.test\"] };",
  "with the environment": 'export const base = { enabled: true, disableSignUp: process.env.CLOSED === "1", list: [process.env.ORIGIN!] };',
  spread: "const more = { enabled: true, list: [\"https://a.test\"] };\nexport const base = { ...more, disableSignUp: false };",
  "a part of another": "export const all = { login: { enabled: true, disableSignUp: false, list: [\"https://a.test\"] } };\nexport const base = all.login;",
  "a cast": "export const base = { enabled: true, disableSignUp: false, list: [\"https://a.test\"] } as unknown as { enabled: boolean; disableSignUp: boolean; list: string[] };",
  "a package's value": 'import { defu } from "defu";\nexport const base = defu({ enabled: true, disableSignUp: false, list: ["https://a.test"] }, {});',
  "a class": "class Settings { enabled = true; disableSignUp = false; list = [\"https://a.test\"]; close() { this.disableSignUp = true; } }\nexport const base = new Settings();",
  "a call": "const make = () => ({ enabled: true, disableSignUp: false, list: [\"https://a.test\"] });\nexport const base = make();",
  "a call that keeps it": "const kept = { enabled: true, disableSignUp: false, list: [\"https://a.test\"] };\nexport const make = () => kept;\nexport const base = make();",
  "a call that keeps it, after a constant": "const kept = { enabled: true, disableSignUp: false, list: [\"https://a.test\"] };\nexport const make = () => { const one = kept; return one; };\nexport const base = make();\nmake().list.push(\"https://c.test\");",
  frozen: "export const base = Object.freeze({ enabled: true, disableSignUp: false, list: [\"https://a.test\"] });",
  "a call after constants": "function make() { const shut = process.env.CLOSED === \"1\"; const on = true; return { enabled: on, disableSignUp: shut, list: [\"https://a.test\"] }; }\nexport const base = make();",
  "a call that takes steps": "function make() { const o = { enabled: true, disableSignUp: false, list: [\"https://a.test\"] }; if (process.env.CLOSED) o.disableSignUp = true; return o; }\nexport const base = make();",
  "a list that is read": "const ALL = [\"https://a.test\", \"http://b.test\"];\nexport const base = { enabled: ALL.includes(\"https://a.test\"), disableSignUp: false, list: ALL.filter((x) => x.startsWith(\"https:\")) };",
  "a list that is changed": "const ALL = [\"https://a.test\", \"http://b.test\"];\nexport const base = { enabled: true, disableSignUp: false, list: ALL.slice(0) };\nALL.reverse();",
  "a variable split": 'export const base = { enabled: true, disableSignUp: false, list: process.env.ORIGIN!.split(",").map((x) => x.trim()) };',
  "held by another": "export const base = { enabled: true, disableSignUp: false, list: [\"https://a.test\"] };\nexport const copy = { ...base, was: base };",
  "held by another that is changed": "export const base = { enabled: true, disableSignUp: false, list: [\"https://a.test\"] };\nexport const copy = { ...base, was: base };\ncopy.list.push(\"https://c.test\");\ncopy.was.disableSignUp = true;",
  "a getter": "let shut = false;\nexport const shutIt = () => { shut = true; };\nexport const base = { enabled: true, get disableSignUp() { return shut; }, list: [\"https://a.test\"] };",
};
const PLAIN = ["literal", "with the environment", "spread", "a part of another", "a cast", "a call", "a call after constants", "frozen", "a list that is read", "a variable split", "held by another"];
const AXES = ["none", "touch", "opaque", "rule", "none", "touch", "opaque", "rule", "none", "way", "route", "all", "none"];
const LOCK = "function lock(o: any): any { try { o.disableSignUp = true; } catch {} return o; }\n";
/** What touches it (`B` is the name it has there). The ones of `READS` change nothing. */
const TOUCHES: string[] = [
  "B.disableSignUp = true;",
  '(B as any)["disableSignUp"] = true;',
  "const alias = B;\n(alias as any).disableSignUp = true;",
  "const alias: any = B;\nalias.list.push(\"https://b.test\");",
  "const { list } = B;\nlist.push(\"https://b.test\");",
  "lock(B);",
  "lock(B as never);",
  "lock(B as unknown as string);",
  "export const kept = lock(B);",
  "export const shut = process.env.CLOSED !== undefined && lock(B);",
  "[B].forEach(lock);",
  "Array.from([B], lock);",
  "for (const x of [B]) lock(x);",
  "Object.assign(B, { disableSignUp: true });",
  "Reflect.set(B, \"disableSignUp\", true);",
  "[(B as any).disableSignUp] = [true];",
  "({ x: (B as any).disableSignUp } = { x: true });",
  "const table = { rows: [B] };\nlock(table.rows[0]);",
  "const get = () => B;\nlock(get());",
  "const by = new Map([[\"a\", B]]);\nlock(by.get(\"a\"));",
  "class Closer { constructor(public o: any) { lock(o); } }\nexport const closer = new Closer(B);",
  "(B as any).close?.();",
  "delete (B as any).enabled;",
  "(true ? B : null as any).disableSignUp = true;",
  "B.list.length = 0;",
  "export const copy2 = { ...B };\ncopy2.list.push(\"https://b.test\");",
  "Object.values(B).forEach((x: any) => { if (Array.isArray(x)) x.push(\"https://b.test\"); });",
];
const READS: string[] = ["", "", "export const seen = B.enabled;", "if (B.disableSignUp) console.debug(\"closed\");", "export const text = `${B.enabled} ${B.list.length}`;", "console.debug(B.enabled);", "export type Base = typeof B;", "export const same = B.list === undefined;", "export const keys = Object.keys(B);", "export const text = JSON.stringify({ on: B.enabled });", "export const copy2 = { ...B };"];
/** A registry a hook reads (the app's, or one a package keeps, which no reference shows), and what adds a rule to it as a module loads. */
const REGISTRY = "export const rules: Array<(email: string) => void> = [];\nexport const register = (r: (email: string) => void) => { rules.push(r); };\nexport const check = (user: { email: string }) => { for (const r of rules) r(user.email); };\n";
const RULE: Record<string, string> = {
  none: "",
  "a call": 'register((email) => { if (email.endsWith("@evil.test")) throw new Error("no"); });',
  "a call that throws a ConvexError": 'register((email) => { if (email.endsWith("@evil.test")) throw new ConvexError("no"); });',
  "a constant's call": 'export const added = register((email) => { if (email.endsWith("@evil.test")) throw new Error("no"); });',
  "a package's": 'addRule((email: string) => { if (email.endsWith("@evil.test")) throw new Error("no"); });',
  "a package's, in a constant": 'export const added = addRule((email: string) => { if (email.endsWith("@evil.test")) throw new Error("no"); });',
  "a client's setting": "configure();",
  "a plain object": "settings.open = true;",
  "a push": 'rules.push((email) => { if (email.endsWith("@evil.test")) throw new Error("no"); });',
};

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

interface App {
  files: Files;
  /** Everything it does is one of the things the rule carries: it has to convert, and not only to close. */
  plain: boolean;
  says: string;
}
function compose(seed: number, set: { rule?: string; by?: string; loads?: string } = {}): App {
  const pick = random(seed);
  // One thing is hostile in most apps, so nothing else closes one for it; in some all are, and in others none: those have to
  // convert, wherever the modules are.
  const hostile = AXES[seed % AXES.length]!;
  const is = (...axes: string[]) => axes.includes(hostile) || hostile === "all";
  /** The next of a list, over the apps that take one of it: by turns, so a few hundred apps have each. */
  const turn = <T,>(list: readonly T[], ...axes: string[]): T => {
    const mine = AXES.flatMap((x, i) => (axes.includes(x) ? [i] : []));
    return list[(Math.floor(seed / AXES.length) * mine.length + mine.indexOf(seed % AXES.length)) % list.length]!;
  };
  const built = is("opaque") ? turn(Object.keys(BUILT).filter((x) => !PLAIN.includes(x)), "opaque", "all") : pick(PLAIN);
  const touch = is("touch", "opaque") ? turn(TOUCHES, "touch", "opaque", "all") : pick(READS);
  const rule = set.rule ?? (is("rule") ? turn(Object.keys(RULE).filter((x) => x !== "none"), "rule", "all") : "none");
  // Where Better Auth's module is, where the option is, and where the code that touches it is.
  const home = pick(["convex/auth.ts", "convex/auth.ts", "convex/_lib/auth.ts", "backend/auth.ts"]);
  let place = pick(["here", "convex/lib/base.ts", "convex/_lib/base.ts", "shared/base.ts"]);
  const by = set.by ?? pick(["here", "convex/setup.ts", "convex/_lib/setup.ts", "shared/setup.ts"]);
  const loads = set.loads ?? pick(["import", "named", "through", "http", "test"]);
  const way = is("way") ? turn(["closed function", "wrapped call", "wrapped result", "harmless beside a guard"], "way", "all") : pick(["direct", "const", "factory", "spread"]);
  const route = pick(!is("route") ? ["registerRoutes", "registerRoutes", "in a loop"] : ["in an if", "in a function", "in a loop over nothing", "none"]);

  // (Better Auth's module would load the one that needs what it has not made yet.)
  if (by !== "here" && /import|named|through/.test(loads)) place = place === "here" ? "convex/lib/base.ts" : place;
  const files: Files = { "package.json": "{}", "convex/convex.config.ts": CONFIG, "convex/schema.ts": 'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n' };
  const from = (file: string, to: string) => {
    const p = posix.relative(posix.dirname(file), to).replace(/\.ts$/, "");
    return p.startsWith(".") ? p : `./${p}`;
  };
  const add = (file: string, head: string, body: string) => {
    files[file] = `${head}${files[file] ?? ""}${body}`;
  };
  // The option.
  const kept = rule === "none" ? pick(["", "", "a client", "a plain object"]) : rule === "a client's setting" ? "a client" : rule;
  const client = kept === "a client";
  const object = kept === "a plain object";
  const hooked = rule !== "none" && !client && !object;
  if (object) files["convex/lib/settings.ts"] = "export const settings = { open: false, shut: [\"@evil.test\"] };\n";
  if (client) files["convex/lib/mail.ts"] = 'import { Client } from "acme-mail";\nexport const mailer = new Client(process.env.ORIGIN!);\n';
  const baseFile = place === "here" ? home : place;
  const registry = "convex/lib/registry.ts";
  const packaged = rule.startsWith("a package's");
  if (hooked && !packaged) files[registry] = REGISTRY;
  const option = `${BUILT[built]}\n`;
  // What touches it. (In the same module it runs there; elsewhere, only if something loads that module.)
  const inline = by === "here";
  const setup = inline ? home : by;
  const effect = `${touch.replace(/\bB\b/g, "base")}\n${RULE[rule]}\n`;
  const needs = `${touch.includes("base") || /\bB\b/.test(touch) ? `import { base } from "${from(setup, baseFile)}";\n` : ""}${rule === "a client's setting" ? 'import { configure } from "acme-mail";\n' : rule === "a plain object" ? `import { settings } from "${from(setup, "convex/lib/settings.ts")}";\n` : packaged ? 'import { addRule } from "acme-rules";\n' : hooked ? `import { ${rule === "a push" ? "rules" : "register"} } from "${from(setup, registry)}";\n` : ""}${rule.includes("ConvexError") ? 'import { ConvexError } from "convex/values";\n' : ""}`;
  // Better Auth's module.
  const inner = "{ database: authComponent.adapter(ctx), emailAndPassword: base, trustedOrigins: base.list, " + (hooked ? `databaseHooks: { user: { create: { before: (user: any) => { ${packaged ? "checkRules(user.email)" : "check(user)"}; } } } }, ` : "") + (object ? "databaseHooks: { user: { create: { before: (user: any) => { if (!settings.open && settings.shut.some((x) => user.email.endsWith(x))) throw new Error(\"no\"); } } } }, " : "") + (client ? "emailVerification: { sendVerificationEmail: () => mailer.send() }, " : "") + "plugins: [convex()] }";
  const fn = (body: string, name = "createAuth") => `export const ${name} = (ctx: any) => ${body};\n`;
  const create: Record<string, string> = {
    direct: fn(`betterAuth(${inner})`),
    const: fn(`{ const options = ${inner}; const auth = betterAuth(options); return auth; }`),
    factory: fn(`(${inner})`, "optionsOf") + fn("betterAuth(optionsOf(ctx))"),
    spread: fn(`(${inner})`, "optionsOf") + fn("betterAuth({ ...optionsOf(ctx) })"),
    "closed function": `const closed = (f: any) => (ctx: any) => { const auth = f(ctx); auth.options.emailAndPassword = { ...auth.options.emailAndPassword, disableSignUp: true }; return auth; };\n${fn(`betterAuth(${inner})`, "createBase")}export const createAuth = closed(createBase);\n`,
    "wrapped call": fn(`betterAuth(locked(${inner}))`).replace("export", "const locked = (o: any): any => ({ ...o, emailAndPassword: { ...o.emailAndPassword, disableSignUp: true } });\nexport"),
    "wrapped result": fn(`guard(betterAuth(${inner}))`).replace("export", "const guard = (a: any): any => { a.options.emailAndPassword = { ...a.options.emailAndPassword, disableSignUp: true }; return a; };\nexport"),
    "harmless beside a guard": fn(`(${inner})`, "optionsOf") + fn('{ if (process.env.CLOSED !== "1") { return betterAuth({ ...optionsOf(ctx), appName: "Notes" }); } else { throw new Error("closed"); } }'),
  };
  const libs = `import { createClient } from "@convex-dev/better-auth";\nimport { convex } from "@convex-dev/better-auth/plugins";\nimport { betterAuth } from "better-auth";\nimport { components } from "${from(home, "convex/_generated/api")}";\n${client ? `import { mailer } from "${from(home, "convex/lib/mail.ts")}";\n` : ""}${object ? `import { settings } from "${from(home, "convex/lib/settings.ts")}";\n` : ""}${packaged ? 'import { checkRules } from "acme-rules";\n' : hooked ? `import { check } from "${from(home, registry)}";\n` : ""}export const authComponent = createClient(components.betterAuth);\n`;
  const usesLock = touch.includes("lock(") || touch.includes("lock)");
  if (place !== "here") files[baseFile] = option;
  const loader = !inline && loads === "import" ? `import "${from(home, setup)}";\n` : !inline && loads === "named" ? `import { ready } from "${from(home, setup)}";\n` : !inline && loads === "through" ? 'import { deep } from "./deep";\n' : "";
  const head = `${loader}${place === "here" ? "" : `import { base } from "${from(home, baseFile)}";\n`}${inline ? needs.replace(/import \{ base \}[^\n]*\n/, "") : ""}${libs}`;
  add(home, head, `${place === "here" ? option : ""}${inline ? `${usesLock ? LOCK : ""}${effect}` : ""}${!inline && loads === "named" ? "export const isReady = () => ready;\n" : ""}${!inline && loads === "through" ? "export const isDeep = () => deep;\n" : ""}${create[way]}`);
  if (!inline) {
    add(setup, needs, `${usesLock ? LOCK : ""}${effect}export const ready = true;\n`);
    if (loads === "through") files[posix.join(posix.dirname(home), "deep.ts")] = `import { ready } from "${from(posix.join(posix.dirname(home), "deep.ts"), setup)}";\nexport const deep = () => ready;\n`;
    if (loads === "test") files["convex/auth.test.ts"] = `import "${from("convex/auth.test.ts", setup)}";\n`;
  }
  if (home !== "convex/auth.ts") files["convex/auth.ts"] = `export { authComponent, createAuth } from "${from("convex/auth.ts", home)}";\n`;
  const register = "authComponent.registerRoutes(http, createAuth);";
  const routes: Record<string, string> = { registerRoutes: `${register}\n`, "in an if": `if (process.env.OPEN === "1") ${register}\n`, "in a loop": `for (const method of ["GET", "POST"] as const) http.route({ pathPrefix: "/api/auth/", method, handler: httpAction(async (ctx, request) => createAuth(ctx).handler(request)) });\n`, "in a loop over nothing": `for (const method of [] as Array<"GET">) http.route({ pathPrefix: "/api/auth/", method, handler: httpAction(async (ctx, request) => createAuth(ctx).handler(request)) });\n`, "in a function": `export const routes = () => { ${register} };\n`, none: "" };
  files["convex/http.ts"] = `import { httpRouter } from "convex/server";\n${route.startsWith("in a loop") ? 'import { httpAction } from "./_generated/server";\n' : ""}import { ${route.startsWith("in a loop") ? "" : "authComponent, "}createAuth } from "./auth";\n${!inline && loads === "http" ? `import "${from("convex/http.ts", setup)}";\n` : ""}const http = httpRouter();\n${routes[route]}export default http;\n`;
  return {
    files,
    // (A statement of a module that Ember does not load is lost, whatever it is.)
    plain: hostile === "none" && !/^if/.test(touch),
    says: `seed ${seed}: ${JSON.stringify({ built, touch, rule, home, place, by, loads, way, route, kept })}`,
  };
}

/** What each app gives Better Auth when a request comes; `closed`: the converted one does not load, for a `todo()`. */
function both(app: App, env: Record<string, string>, name: string) {
  const dir = project(name);
  for (const [f, text] of Object.entries(app.files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  const was = runner(app.files, env);
  let original: Options | undefined;
  let http: { routes: Array<(ctx: unknown) => unknown> };
  try {
    http = was.load("convex/http.ts").default as typeof http;
  } catch (e) {
    if (!/only a getter|read only property|not extensible|Cannot delete property/.test((e as Error).message)) throw e;
    return undefined; // an app that does not start
  }
  try {
    http.routes[0]?.({});
    original = was.at.given;
  } catch (e) {
    if ((e as Error).message !== "closed") throw e;
  }
  const r = migrateConvex({ src: join(dir, "convex"), dryRun: true });
  const manual = r.findings.filter((f) => f.severity === "manual").map((f) => f.message);
  // The Worker's modules, from what is on disk.
  const out: Files = Object.fromEntries(Object.entries(app.files).filter(([f]) => !f.startsWith("convex/")));
  for (const f of r.files) if (f.status !== "skipped" && f.file.endsWith(".ts")) out[`ember/${f.file}`] = r.outputs[f.file] ?? app.files[`convex/${f.file}`]!;
  const now = runner(out, env);
  let converted: Options | "closed";
  /** Whether some module of the original does not load either: the Worker, which has them all, does not start. */
  const throws = () => {
    try {
      const all = runner(app.files, env);
      for (const f of Object.keys(app.files)) if (f.startsWith("convex/") && isDiscovered(f.slice(7)) && !f.endsWith("config.ts")) all.load(f);
      return false;
    } catch {
      return true;
    }
  };
  try {
    for (const f of Object.keys(out)) if (f.startsWith("ember/") && isDiscovered(f.slice(6)) && f !== "ember/auth.config.ts") now.load(f);
    converted = resolveAuthConfig(now.load("ember/auth.config.ts").default as never, env) as unknown as Options;
  } catch (e) {
    if (!/TODO\(ember\)|was not converted by/.test((e as Error).message) && !throws()) throw new Error(`${app.says}: ${(e as Error).message}\n${JSON.stringify(r.outputs, null, 1)}`);
    converted = "closed";
  }
  // (One inside a callback: the deploy refuses it too, test/auth-todo.test.ts.)
  if (/\btodo\(/.test(r.outputs["auth.config.ts"] ?? "")) converted = "closed";
  return { original: meaning(original), converted: converted === "closed" ? converted : meaning(converted), manual, config: r.outputs["auth.config.ts"] ?? "" };
}

/** A run of many more, by hand, starts at another seed: `EMBER_PROPERTY=1000-3000`. */
const [FIRST, LAST] = (process.env.EMBER_PROPERTY ?? "0-120").split("-").map(Number) as [number, number];
const PARTS = 4;
describe("the converted app gives Better Auth what the original gave it, or is closed", () => {
  it.each(Array.from({ length: PARTS }, (_, i) => i))("generated apps, part %i", (part) => {
    let same = 0;
    for (let seed = FIRST + part; seed < LAST; seed += PARTS) {
      const app = compose(seed);
      const show = () => `${app.says}\n${Object.entries(app.files).filter(([f]) => !/config\.ts|schema|package/.test(f)).map(([f, t]) => `// ${f}\n${t}`).join("\n")}`;
      const env = { CLOSED: "0", ORIGIN: "https://a.test", ...(seed % 2 ? { OPEN: "1" } : {}) };
      const ran = both(app, env, `p${seed}`);
      if (!ran) continue;
      const { original, converted, manual, config } = ran;
      if (converted === "closed") {
        expect(manual.length, `closed, with no manual item: ${show()}`).toBeGreaterThan(0);
        expect(app.plain, `only read, and refused: ${show()}\n${manual.join("\n")}`).toBe(false);
      } else {
        expect(converted, `${show()}\n// auth.config.ts\n${config}`).toEqual(original);
        same++;
      }
    }
    expect(same, "apps that convert").toBeGreaterThan((LAST - FIRST) / PARTS / 8);
  }, 600_000);

  // What only the callbacks use: changed by a module that both apps load, only the original, or only Ember.
  it.each(Object.keys(RULE).filter((x) => x !== "none"))("%s, by whichever app loads the module that changes it", (rule) => {
    for (const [by, loads] of [["convex/setup.ts", "import"], ["convex/setup.ts", "http"], ["convex/_lib/setup.ts", "named"], ["convex/setup.ts", "test"]] as const) {
      const app = compose(0, { rule, by, loads }); // (seed 0: nothing else is hostile)
      const { original, converted, manual, config } = both(app, { CLOSED: "0", ORIGIN: "https://a.test" }, `w${posix.basename(by)}${loads}`)!;
      if (converted === "closed") expect(manual.length, app.says).toBeGreaterThan(0);
      else expect(converted, `${app.says}\n${config}`).toEqual(original);
    }
  });

  it("the generator reaches every shape", () => {
    const seen = Array.from({ length: 120 }, (_, seed) => compose(seed).says).join("\n");
    for (const x of [...Object.keys(BUILT), ...Object.keys(RULE), "closed function", "wrapped call", "wrapped result", "harmless beside a guard", "in an if", "in a function", "in a loop", "in a loop over nothing", "a client", "a plain object"]) expect(seen.includes(JSON.stringify(x)), x).toBe(true);
    for (const x of [...TOUCHES, ...READS]) expect(seen.includes(`"touch":${JSON.stringify(x)}`), x).toBe(true);
  });
});
