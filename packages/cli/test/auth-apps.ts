// Generated Convex apps with Better Auth, and what they give it before and after `ember migrate convex` (#238): for
// migrate-auth-property.test.ts, migrate-auth-touches.test.ts and migrate-auth-load.test.ts. An app is how one option is
// built × what else touches it × which module does that and how it is loaded × how the options get to Better Auth × how the
// route is made.
//
// Both apps run for real. The original's modules run as Convex loads them for a request to /api/auth: http.ts and what it
// imports. The converted ones run as Ember's Worker does: what `discover()` finds, by name, but the modules of actions only
// (`lazyActionModules`), then http.ts, then ember/auth.config.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { defineAuth, resolveAuthConfig, todo } from "@freecorps/ember-auth";
import * as server from "@freecorps/ember-server";
import ts from "typescript";
import { lazyActionModules } from "../src/build.ts";
import { migrateConvex } from "../src/migrate/index.ts";
import { isDiscovered, RESERVED } from "../src/modules.ts";
import { CONFIG, project } from "./better-auth-app.ts";

export type Files = Record<string, string>;
type Options = Record<string, unknown>;
type Hook = (user: { email: string }) => unknown;

/** Runs modules (paths from the project's root) with stand-ins for the packages; `given`: what `betterAuth()` was last given. */
function runner(files: Files, given: Record<string, string>) {
  const env = { ...given }; // (what one app writes in it is its own)
  const cache = new Map<string, { exports: Record<string, unknown> }>();
  const at: { given?: Options; routes: Array<(http: unknown) => void> } = { routes: [] };
  const rules: Array<(email: string) => void> = [];
  const plugin = (id: string) => (options?: unknown) => ({ id, options });
  const define = (type: string) => (d: object) => ({ [Symbol.for("ember.function")]: true, type, visibility: "public", args: {}, handler: (d as { handler?: unknown }).handler ?? d });
  const mail = { off: false };
  let allow = "*";
  const lib: Record<string, unknown> = {
    createClient: () => ({ adapter: () => ({}), registerRoutes: (http: { routes: unknown[] }, create: () => unknown) => void http.routes.push(create) }),
    betterAuth: (o: Options) => ((at.given = o), { api: {}, options: o, handler: () => null }),
    convex: plugin("convex"), organization: plugin("organization"), jwt: plugin("jwt"),
    httpRouter: () => {
      const routes: unknown[] = [];
      return { routes, route: (r: { handler: unknown }) => void routes.push(r.handler) };
    },
    httpAction: (f: (ctx: unknown, request: unknown) => unknown) => (ctx: unknown) => f(ctx, {}),
    addRule: (r: (email: string) => void) => rules.push(r), checkRules: (email: string) => { for (const r of rules) r(email); },
    // A client that keeps what the package was told before it was made.
    Client: class { off = mail.off; send() { return !this.off; } }, configure: () => { mail.off = true; },
    ConvexError: class extends Error {}, query: define("query"), action: define("action"), env,
    // A package's one setting: the last module that writes it wins.
    setAllow: (x: string) => void (allow = x), allowed: (email: string) => allow === "*" || email.endsWith(allow),
    createAccessControl: (all: object) => ({ all, newRole: (can: object) => ({ can }) }), defineAuth, todo, components: {}, defu: (a: object, b: object) => ({ ...b, ...a }),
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
async function meaning(o: Options | undefined) {
  if (!o) return { served: false };
  const hook = (o.databaseHooks as { user?: { create?: { before?: Hook } } } | undefined)?.user?.create?.before;
  const lets = async (email: string) => {
    try {
      await hook?.({ email });
      return true;
    } catch {
      return false;
    }
  };
  return { served: true, emailAndPassword: structuredClone(o.emailAndPassword), trustedOrigins: structuredClone(o.trustedOrigins), good: await lets("x@a.test"), evil: await lets("x@evil.test"), organization: JSON.stringify((o.plugins as Array<{ id: string; options?: unknown }> | undefined)?.find((p) => p.id === "organization")), sends: await (o.emailVerification as { sendVerificationEmail?: () => unknown } | undefined)?.sendVerificationEmail?.() };
}

// ------------------------------------------------------------------------------------------------------- the shapes

/** How the option is built; `base` is what the touches reach for. */
export const BUILT: Record<string, string> = {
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
  "a list of objects that a loop writes": 'const ROWS = [{ u: "https://a.test" }];\nfor (const x of ROWS) x.u = "https://c.test";\nexport const base = { enabled: true, disableSignUp: false, list: [ROWS[0]!.u] };',
  "a getter over what is written": "let shut = false;\nexport const base = { enabled: true, get disableSignUp() { return shut; }, list: [\"https://a.test\"] };\nshut = true;",
  "a variable split": 'export const base = { enabled: true, disableSignUp: false, list: process.env.ORIGIN!.split(",").map((x) => x.trim()) };',
  "held by another": "export const base = { enabled: true, disableSignUp: false, list: [\"https://a.test\"] };\nexport const copy = { ...base, was: base };",
  "held by another that is changed": "export const base = { enabled: true, disableSignUp: false, list: [\"https://a.test\"] };\nexport const copy = { ...base, was: base };\ncopy.list.push(\"https://c.test\");\ncopy.was.disableSignUp = true;",
  "the environment, taken apart": 'const { ORIGIN, CLOSED = "0" } = process.env;\nexport const base = { enabled: true, disableSignUp: CLOSED === "1", list: [ORIGIN!] };',
  "the environment of _generated/server": 'import { env } from "GENERATED";\nexport const base = { enabled: true, disableSignUp: env.CLOSED === "1", list: [env.ORIGIN!] };',
  "an enum": 'export enum Mode { Open = "0", Closed = "1" }\nexport const base = { enabled: true, disableSignUp: process.env.CLOSED === Mode.Closed, list: ["https://a.test"] };',
  "the names and the text of others": 'const BY = { "https://a.test": 1 };\nexport const base = { enabled: JSON.stringify({ on: true }) !== "", disableSignUp: false, list: Object.keys(BY) };',
  "a getter": "let shut = false;\nexport const shutIt = () => { shut = true; };\nexport const base = { enabled: true, get disableSignUp() { return shut; }, list: [\"https://a.test\"] };",
};
const PLAIN = ["literal", "with the environment", "spread", "a part of another", "a cast", "a call", "a call after constants", "frozen", "a list that is read", "a variable split", "held by another", "the environment, taken apart", "the environment of _generated/server", "an enum", "the names and the text of others"];
const AXES = ["none", "touch", "opaque", "rule", "none", "touch", "opaque", "rule", "none", "way", "route", "all", "none"];
const LOCK = "function lock(o: any): any { try { o.disableSignUp = true; } catch {} return o; }\n";
/** What touches it (`B` is the name it has there). The ones of `READS` change nothing. */
export const TOUCHES: string[] = [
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
  "lock(Object.values(whole).find((x: any) => x?.list));",
  "Object.values(B).forEach((x: any) => { if (Array.isArray(x)) x.push(\"https://b.test\"); });",
];
export const READS: string[] = ["", "", "export const seen = B.enabled;", "if (B.disableSignUp) console.debug(\"closed\");", "export const text = `${B.enabled} ${B.list.length}`;", "console.debug(B.enabled);", "export type Base = typeof B;", "export const same = B.list === undefined;", "export const keys = Object.keys(B);", "export const text = JSON.stringify({ on: B.enabled });", "export const copy2 = { ...B };", "for (const x of B.list) console.debug(x);", "export const known = new Set(B.list);"];
/** Better Auth's own plugins, given constants. `V`: what is declared first. */
export const PLUGINS: Record<string, { before: string; plugin: string }> = {
  none: { before: "", plugin: "" },
  constants: { before: "const TEAMS = { enabled: true };\nconst LIMIT = 5;\n", plugin: "organization({ teams: TEAMS, organizationLimit: LIMIT }), " },
  "access control": { before: 'const ac = createAccessControl({ note: ["read", "write"] } as const);\nconst owner = ac.newRole({ note: ["read", "write"] });\n', plugin: "organization({ ac, roles: { owner } }), " },
};
/** A registry a hook reads (the app's, or one a package keeps, which no reference shows), and what adds a rule to it as a module loads. */
const REGISTRY = "export const rules: Array<(email: string) => void> = [];\nexport const register = (r: (email: string) => void) => { rules.push(r); };\nexport const check = (user: { email: string }) => { for (const r of rules) r(user.email); };\n";
export const RULE: Record<string, string> = {
  none: "",
  "a call": 'register((email) => { if (email.endsWith("@evil.test")) throw new Error("no"); });',
  "a call that throws a ConvexError": 'register((email) => { if (email.endsWith("@evil.test")) throw new ConvexError("no"); });',
  "a constant's call": 'export const added = register((email) => { if (email.endsWith("@evil.test")) throw new Error("no"); });',
  "a package's": 'addRule((email: string) => { if (email.endsWith("@evil.test")) throw new Error("no"); });',
  "a package's, in a constant": 'export const added = addRule((email: string) => { if (email.endsWith("@evil.test")) throw new Error("no"); });',
  "a package's, by a subpath": 'addRule((email: string) => { if (email.endsWith("@evil.test")) throw new Error("no"); });',
  "a setting of a package": 'setAllow("@a.test");',
  "a setting two modules make": 'setAllow("@a.test");',
  "a client's setting": "configure();",
  "a client's setting, by a handler": "export const turn = turning({ args: {}, handler: async () => { (mailer as any).off = true; } });",
  "a plain object": "settings.open = true;",
  "a plain object, by a handler": "export const turn = turning({ args: {}, handler: async () => { settings.open = true; } });",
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

/** How the options get to Better Auth: carried, and refused. */
const WAYS = ["direct", "const", "factory", "spread", "a wrapper"];
export const HOSTILE_WAYS = ["closed function", "wrapped call", "wrapped result", "harmless beside a guard", "a guard around it", "a guard before the options", "a harmless option that acts", "a harmless option beside the others that acts", "an option that is another at each request", "a guard in the route's function", "a guard in a wrapper of the route"];
/** Of these, the one that says something to a package as the options are made. */
const TELLS = "a harmless option beside the others that acts";
/** What a module that touches something declares besides: Ember loads one of actions only when an action of it runs. */
const DECLARED: Record<string, string> = {
  nothing: "",
  "a query": "export const me = query({ args: {}, handler: async () => null });\n",
  "an action": "export const act = action({ args: {}, handler: async () => null });\n",
  "an action of a builder of its own": "const authed = (d: any) => action(d);\nexport const act = authed({ args: {}, handler: async () => null });\n",
};
export interface App {
  files: Files;
  /** Everything it does is one of the things the rule carries: it has to convert, and not only to close. */
  plain: boolean;
  says: string;
}
type Choices = Partial<Record<"built" | "touch" | "rule" | "home" | "place" | "by" | "loads" | "way" | "route" | "kept" | "plugins" | "declared", string>>;
export function compose(seed: number, set: Choices = {}): App {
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
  const built = set.built ?? (is("opaque") ? turn(Object.keys(BUILT).filter((x) => !PLAIN.includes(x)), "opaque", "all") : pick(PLAIN));
  const touch = set.touch ?? (is("touch", "opaque") ? turn(TOUCHES, "touch", "opaque", "all") : pick(READS));
  const chosen = set.rule ?? (is("rule") ? turn(Object.keys(RULE).filter((x) => x !== "none"), "rule", "all") : "none");
  // Where Better Auth's module is, where the option is, and where the code that touches it is.
  const home = set.home ?? pick(["convex/auth.ts", "convex/auth.ts", "convex/_lib/auth.ts", "backend/auth.ts"]);
  let place = set.place ?? pick(["here", "convex/lib/base.ts", "convex/_lib/base.ts", "shared/base.ts"]);
  const by = set.by ?? pick(["here", "convex/setup.ts", "convex/_lib/setup.ts", "shared/setup.ts"]);
  const loads = set.loads ?? pick(["import", "named", "through", "http", "test", "gone"]);
  const way = set.way ?? (is("way") ? turn(HOSTILE_WAYS, "way", "all") : pick(WAYS));
  const rule = way === TELLS ? "a setting of a package" : chosen;
  const route = set.route ?? pick(!is("route") ? ["registerRoutes", "registerRoutes", "in a loop"] : ["in an if", "in a function", "in a loop over nothing", "none"]);

  const plugins = set.plugins ?? pick(["none", "none", "constants", "access control"]);
  const declared = set.declared ?? (/^convex\/(?!_)/.test(by) ? pick(["nothing", "nothing", ...Object.keys(DECLARED)]) : "nothing");
  // (Better Auth's module would load the one that needs what it has not made yet.)
  if (by !== "here" && /import|named|through|gone/.test(loads)) place = place === "here" ? "convex/lib/base.ts" : place;
  const files: Files = { "package.json": "{}", "convex/convex.config.ts": CONFIG, "convex/schema.ts": 'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n' };
  const from = (file: string, to: string) => {
    const p = posix.relative(posix.dirname(file), to).replace(/\.ts$/, "");
    return p.startsWith(".") ? p : `./${p}`;
  };
  const add = (file: string, head: string, body: string) => {
    files[file] = `${head}${files[file] ?? ""}${body}`;
  };
  // The option.
  const kept = set.kept ?? (rule === "none" ? pick(["", "", "a client", "a plain object", "a module loaded as it runs"]) : rule.startsWith("a client's setting") ? "a client" : rule.startsWith("a plain object") ? "a plain object" : rule);
  const client = kept === "a client";
  const object = kept === "a plain object";
  const setting = rule.startsWith("a setting");
  const later = kept === "a module loaded as it runs";
  const hooked = rule !== "none" && !client && !object;
  if (object) files["convex/lib/settings.ts"] = "export const settings = { open: false, shut: [\"@evil.test\"] };\n";
  if (client) files["convex/lib/mail.ts"] = 'import { Client } from "acme-mail";\nexport const mailer = new Client(process.env.ORIGIN!);\n';
  const baseFile = place === "here" ? home : place;
  const registry = "convex/lib/registry.ts";
  const packaged = rule.startsWith("a package's") || setting;
  // (The same name at the root is another module: the text of a callback, moved there, would load that one.)
  if (later) {
    files[posix.join(posix.dirname(home), "policy.ts")] = 'export const allow = (email: string) => !email.endsWith("@evil.test");\n';
    if (posix.dirname(home) !== "convex") files["convex/policy.ts"] = "export const allow = (_email: string) => true;\n";
  }
  if (hooked && !packaged) files[registry] = REGISTRY;
  const option = `${BUILT[built]!.replace("GENERATED", from(baseFile, "convex/_generated/server"))}\n`;
  // What touches it. (In the same module it runs there; elsewhere, only if something loads that module.)
  const inline = by === "here";
  const setup = inline ? home : by;
  const effect = `${touch.replace(/\bB\b/g, "base")}\n${way === TELLS ? "" : RULE[rule]}\n`;
  const handler = rule.endsWith("by a handler") ? `import { action as turning } from "${from(setup, "convex/_generated/server")}";\n` : "";
  const needs = `${touch.includes("(whole)") ? `import * as whole from "${from(setup, baseFile)}";\n` : ""}${handler}${touch.includes("base") || /\bB\b/.test(touch) ? `import { base } from "${from(setup, baseFile)}";\n` : ""}${rule === "a client's setting" ? 'import { configure } from "acme-mail";\n' : rule === "a client's setting, by a handler" ? `import { mailer } from "${from(setup, "convex/lib/mail.ts")}";\n` : rule.startsWith("a plain object") ? `import { settings } from "${from(setup, "convex/lib/settings.ts")}";\n` : packaged ? `import { ${setting ? "setAllow" : "addRule"} } from "${rule.includes("subpath") ? "acme-rules/config" : "acme-rules"}";\n` : hooked ? `import { ${rule === "a push" ? "rules" : "register"} } from "${from(setup, registry)}";\n` : ""}${rule.includes("ConvexError") ? 'import { ConvexError } from "convex/values";\n' : ""}`;
  // Better Auth's module.
  const inner = "{ database: authComponent.adapter(ctx), emailAndPassword: " + (way === "an option that is another at each request" ? "{ ...base, enabled: first() }" : "base") + ", trustedOrigins: base.list, " + (hooked ? `databaseHooks: { user: { create: { before: (user: any) => { ${setting ? 'if (!allowed(user.email)) throw new Error("no")' : packaged ? "checkRules(user.email)" : "check(user)"}; } } } }, ` : "") + (object ? "databaseHooks: { user: { create: { before: (user: any) => { if (!settings.open && settings.shut.some((x) => user.email.endsWith(x))) throw new Error(\"no\"); } } } }, " : "") + (later ? `databaseHooks: { user: { create: { before: async (user: any) => { const { allow } = await import("./policy"); if (!allow(user.email)) throw new Error("no"); } } } }, ` : "") + (client ? "emailVerification: { sendVerificationEmail: () => mailer.send() }, " : "") + `${way === "a harmless option that acts" ? "appName: named(base), " : ""}plugins: [${PLUGINS[plugins]!.plugin}convex()] }`;
  const fn = (body: string, name = "createAuth") => `export const ${name} = (ctx: any) => ${body};\n`;
  const create: Record<string, string> = {
    // (`gone`: only what goes with the options names the module, so nothing of the output imports it.)
    direct: fn(loads === "gone" && by !== "here" ? `{ console.debug(ready${rule === "a setting two modules make" ? ", zz" : ""}); return betterAuth(${inner}); }` : `betterAuth(${inner})`),
    const: fn(`{ const options = ${inner}; const auth = betterAuth(options); return auth; }`),
    factory: fn(`(${inner})`, "optionsOf") + fn("betterAuth(optionsOf(ctx))"),
    spread: fn(`(${inner})`, "optionsOf") + fn("betterAuth({ ...optionsOf(ctx) })"),
    "a wrapper": fn(`betterAuth(${inner})`, "createBase") + fn("createBase(ctx)"),
    "a guard around it": fn(`betterAuth(${inner})`, "createBase") + fn('{ if (process.env.OPEN !== "1") throw new Error("closed"); return createBase(ctx); }'),
    "an option that is another at each request": `const calls: number[] = [];\nconst first = () => calls.push(1) === 1;\n${fn(`betterAuth(${inner})`)}`,
    "a guard before the options": fn(`{ if (process.env.OPEN !== "1") throw new Error("closed"); return betterAuth(${inner}); }`),
    [TELLS]: fn(`(${inner})`, "optionsOf") + fn('betterAuth({ ...optionsOf(ctx), appName: String(setAllow("@a.test")) })'),
    "a harmless option that acts": `const named = (o: any): string => { o.disableSignUp = true; return "Notes"; };\n${fn(`betterAuth(${inner})`)}`,
    "a guard in the route's function": fn(`betterAuth(${inner})`),
    "a guard in a wrapper of the route": fn(`betterAuth(${inner})`),
    "closed function": `const closed = (f: any) => (ctx: any) => { const auth = f(ctx); auth.options.emailAndPassword = { ...auth.options.emailAndPassword, disableSignUp: true }; return auth; };\n${fn(`betterAuth(${inner})`, "createBase")}export const createAuth = closed(createBase);\n`,
    "wrapped call": fn(`betterAuth(locked(${inner}))`).replace("export", "const locked = (o: any): any => ({ ...o, emailAndPassword: { ...o.emailAndPassword, disableSignUp: true } });\nexport"),
    "wrapped result": fn(`guard(betterAuth(${inner}))`).replace("export", "const guard = (a: any): any => { a.options.emailAndPassword = { ...a.options.emailAndPassword, disableSignUp: true }; return a; };\nexport"),
    "harmless beside a guard": fn(`(${inner})`, "optionsOf") + fn('{ if (process.env.CLOSED !== "1") { return betterAuth({ ...optionsOf(ctx), appName: "Notes" }); } else { throw new Error("closed"); } }'),
  };
  const libs = `import { createClient } from "@convex-dev/better-auth";\nimport { convex } from "@convex-dev/better-auth/plugins";\nimport { betterAuth } from "better-auth";\nimport { components } from "${from(home, "convex/_generated/api")}";\n${client ? `import { mailer } from "${from(home, "convex/lib/mail.ts")}";\n` : ""}${object ? `import { settings } from "${from(home, "convex/lib/settings.ts")}";\n` : ""}${plugins !== "none" ? 'import { organization } from "better-auth/plugins";\n' : ""}${plugins === "access control" ? 'import { createAccessControl } from "better-auth/plugins/access";\n' : ""}${packaged ? `import { ${setting ? `allowed${way === TELLS ? ", setAllow" : ""}` : "checkRules"} } from "acme-rules";\n` : hooked ? `import { check } from "${from(home, registry)}";\n` : ""}export const authComponent = createClient(components.betterAuth);\n${PLUGINS[plugins]!.before}`;
  const usesLock = touch.includes("lock(") || touch.includes("lock)");
  if (place !== "here") files[baseFile] = option;
  // (Loaded before the other one, and after it by name. Named as that one is, when only what goes names it.)
  const gone = loads === "gone" && way === "direct" && !inline;
  const first = rule === "a setting two modules make" ? "convex/zz.ts" : undefined;
  if (first) files[first] = 'import { setAllow } from "acme-rules";\nsetAllow("*");\nexport const zz = true;\n';
  const loader = (first ? `import ${gone ? "{ zz } from " : ""}"${from(home, first)}";\n` : "") + (!inline && loads === "import" ? `import "${from(home, setup)}";\n` : !inline && (loads === "named" || loads === "gone") ? `import { ready } from "${from(home, setup)}";\n` : !inline && loads === "through" ? 'import { deep } from "./deep";\n' : "");
  const head = `${loader}${place === "here" ? "" : `import { base } from "${from(home, baseFile)}";\n`}${inline ? needs.replace(/import \{ base \}[^\n]*\n/, "") : ""}${libs}`;
  add(home, head, `${place === "here" ? option : ""}${inline ? `${usesLock ? LOCK : ""}${effect}` : ""}${!inline && (loads === "named" || (loads === "gone" && way !== "direct")) ? "export const isReady = () => ready;\n" : ""}${!inline && loads === "through" ? "export const isDeep = () => deep;\n" : ""}${create[way]}`);
  // (Better Auth's module stays loaded, so what it does as it loads is not what is lost.)
  if (inline && declared === "a query") add(home, `import { query } from "${from(home, "convex/_generated/server")}";\n`, DECLARED[declared]!);
  if (!inline) {
    add(setup, `${needs}${declared === "nothing" ? "" : `import { ${declared === "a query" ? "query" : "action"} } from "${from(setup, "convex/_generated/server")}";\n`}`, `${usesLock ? LOCK : ""}${effect}export const ready = true;\n${DECLARED[declared]}`);
    if (loads === "through") files[posix.join(posix.dirname(home), "deep.ts")] = `import { ready } from "${from(posix.join(posix.dirname(home), "deep.ts"), setup)}";\nexport const deep = () => ready;\n`;
    if (loads === "test") files["convex/auth.test.ts"] = `import "${from("convex/auth.test.ts", setup)}";\n`;
  }
  if (home !== "convex/auth.ts") files["convex/auth.ts"] = `export { authComponent, createAuth } from "${from("convex/auth.ts", home)}";\n`;
  const guard = 'if (process.env.OPEN !== "1") throw new Error("closed"); return createAuth(ctx);';
  const given = way === "a guard in the route's function" ? `(ctx) => { ${guard} }` : way === "a guard in a wrapper of the route" ? "guarded" : way === "a wrapper" ? "(ctx) => createAuth(ctx)" : "createAuth";
  const register = `authComponent.registerRoutes(http, ${given});`;
  const routes: Record<string, string> = { registerRoutes: `${register}\n`, "in an if": `if (process.env.OPEN === "1") ${register}\n`, "in a loop": `for (const method of ["GET", "POST"] as const) http.route({ pathPrefix: "/api/auth/", method, handler: httpAction(async (ctx, request) => createAuth(ctx).handler(request)) });\n`, "in a loop over nothing": `for (const method of [] as Array<"GET">) http.route({ pathPrefix: "/api/auth/", method, handler: httpAction(async (ctx, request) => createAuth(ctx).handler(request)) });\n`, "in a function": `export const routes = () => { ${register} };\n`, none: "" };
  files["convex/http.ts"] = `import { httpRouter } from "convex/server";\n${route.startsWith("in a loop") ? 'import { httpAction } from "./_generated/server";\n' : ""}import { ${route.startsWith("in a loop") ? "" : "authComponent, "}createAuth } from "./auth";\n${!inline && loads === "http" ? `import "${from("convex/http.ts", setup)}";\n` : ""}const http = httpRouter();\n${given === "guarded" ? `const guarded = (ctx: any) => { ${guard} };\n` : ""}${routes[route]}export default http;\n`;
  return {
    files,
    // (A statement of a module that Ember does not load is lost, whatever it is.)
    // (Nor is the environment taken apart by another module: `variablesOf` reads the forms that say each name.)
    plain: hostile === "none" && !/^(if|for) /.test(touch) && (built !== "the environment, taken apart" || place === "here"),
    says: `seed ${seed}: ${JSON.stringify({ built, touch, rule, home, place, by, loads, way, route, kept, plugins, declared })}`,
  };
}

/** What a write to a frozen option, or to one with only a getter, throws. */
const FROZEN = /only a getter|read only property|not extensible|Cannot delete property/;
/** What each app gives Better Auth when a request comes; `closed`: the converted one does not load, for a `todo()`. */
export async function both(app: Pick<App, "files" | "says">, env: Record<string, string>, name: string) {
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
    if (!FROZEN.test((e as Error).message)) throw e;
    return undefined; // an app that does not start
  }
  try {
    // (Twice: Convex made the options at each request, and Ember makes them once.)
    await http.routes[0]?.({});
    await http.routes[0]?.({});
    original = was.at.given;
  } catch (e) {
    if (FROZEN.test((e as Error).message)) return undefined;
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
  /** ember/http.ts and the like come after the modules, which are by name. */
  const path = (f: string) => f.slice(6).replace(/\.ts$/, "");
  const found = Object.keys(out).filter((f) => f.startsWith("ember/") && isDiscovered(f.slice(6)) && !/^ember\/(auth|import)\.config\.ts$/.test(f));
  const modules = found.filter((f) => !RESERVED.has(path(f))).sort((x, y) => (path(x) < path(y) ? -1 : 1));
  /** The build evaluates the modules once, by themselves, to see which have only actions. */
  const later = () => {
    const alone = runner(out, env);
    return lazyActionModules(Object.fromEntries(modules.map((f) => [f, alone.load(f)])));
  };
  try {
    const lazy = later();
    for (const f of [...modules.filter((x) => !lazy.has(x)), ...found.filter((x) => RESERVED.has(path(x)))]) now.load(f);
    // (Convex runs each function apart from Better Auth; in Ember one may have run before a request to it.)
    const functions = modules.flatMap((f) => (/\bturning\(/.test(out[f]!) ? [now.load(f).turn as { handler: () => Promise<unknown> }] : []));
    for (const turn of functions) await turn.handler();
    converted = resolveAuthConfig(now.load("ember/auth.config.ts").default as never, env) as unknown as Options;
  } catch (e) {
    if (!/TODO\(ember\)|was not converted by/.test((e as Error).message) && !throws()) throw new Error(`${app.says}: ${(e as Error).message}\n${JSON.stringify(r.outputs, null, 1)}`);
    converted = "closed";
  }
  // (One inside a callback: the deploy refuses it too, test/auth-todo.test.ts.)
  if (/\btodo\(/.test(r.outputs["auth.config.ts"] ?? "")) converted = "closed";
  // A Worker from before compatibility date 2025-04-01: `defineAuth` is given the variables, and a module reads none.
  const starved = async () => {
    try {
      return await meaning(resolveAuthConfig(runner(out, {}).load("ember/auth.config.ts").default as never, { ...env, EMBER_PROJECT: "app" }) as unknown as Options);
    } catch (e) {
      return (e as Error).message;
    }
  };
  return { original: await meaning(original), converted: converted === "closed" ? converted : await meaning(converted), starved, manual, config: r.outputs["auth.config.ts"] ?? "" };
}
