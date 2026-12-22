// `ember migrate convex` on Better Auth (#238): which code makes the options and which only runs an instance made of
// them, the environment read by the modules the options use, and what those options may hold that Ember refuses.
import { rmSync } from "node:fs";
import { codegenOptions, INJECTED_OPTIONS, RESERVED_AUTH_TABLES } from "@freecorps/ember-auth";
import { afterAll, describe, expect, it } from "vitest";
import type { MigrateResult } from "../src/migrate/index.ts";
import { CONFIG, load, ROOT, snippet } from "./better-auth-app.ts";

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const manual = (r: MigrateResult, code?: string) => r.findings.filter((f) => f.severity === "manual" && (!code || f.code === code)).map((f) => f.message);
const config = (r: MigrateResult) => r.outputs["auth.config.ts"]!;
const HEAD = `import { createClient, type GenericCtx } from "@convex-dev/better-auth";
import { convex } from "@convex-dev/better-auth/plugins";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { components } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
export const authComponent = createClient<DataModel>(components.betterAuth);
`;
const OPTIONS = `export const createAuthOptions = (ctx: GenericCtx<DataModel>) => ({
  database: authComponent.adapter(ctx),
  emailAndPassword: { enabled: true },
  plugins: [organization(), convex()],
});
`;
const CREATE = "export const createAuth = (ctx: GenericCtx<DataModel>) => betterAuth(createAuthOptions(ctx));\n";
const files = (auth: string, more: Record<string, string> = {}) => snippet({ "convex.config.ts": CONFIG, "auth.ts": HEAD + auth, ...more });

/** An action's helper that runs Better Auth's handler on a request it makes. */
const relay = (make: string, before = "") => `import { betterAuth } from "better-auth";
import { createAuth, createAuthOptions } from "./auth";
import { action, type ActionCtx } from "./_generated/server";
import { v } from "convex/values";

async function relay(ctx: ActionCtx, path: string, body: string) {
  const started = Date.now();
  try {
    ${before}const auth = ${make};
    const headers = new Headers({ "content-type": "application/json" });
    headers.set("x-relay", "1");
    const request = new Request(\`https://app.test/api/auth/\${path}\`, { method: "POST", headers, body });
    const response = await auth.handler(request);
    const took = Date.now() - started;
    return { status: response.status, headers: [...response.headers], body: await response.text(), took };
  } catch (error) {
    console.error("relay", error);
    throw error;
  }
}
export const send = action({ args: { path: v.string(), body: v.string() }, handler: async (ctx, args) => await relay(ctx, args.path, args.body) });
`;

describe("a function that runs Better Auth itself is not where its options are made", () => {
  it.each([
    ["betterAuth(createAuthOptions(ctx))", "`relay` makes a Better Auth of its own and runs its handler (`auth.handler`)"],
    ["createAuth(ctx)", "`createAuth(ctx)` has no automatic target"],
  ])("%s: one manual item, on the handler, and the config stays open", (make, says) => {
    const r = files(OPTIONS + CREATE, { "relay.ts": relay(make) });
    expect(manual(r)).toEqual([expect.stringContaining(says)]);
    expect(manual(r, "auth-api")).toHaveLength(1);
    expect(config(r)).not.toContain("todo(");
    // It throws until it is ported: the options' function is a placeholder.
    expect(r.outputs["auth.ts"]).toMatch(/export const createAuth(Options)? = notConverted\(/);
    expect(r.outputs["relay.ts"]).toContain("await auth.handler(request)");
  });

  it("the handler of an action, with no name, and a call of the server API", () => {
    const r = files(OPTIONS + CREATE, {
      "who.ts": `import { betterAuth } from "better-auth";
import { createAuthOptions } from "./auth";
import { action } from "./_generated/server";
export const who = action({ args: {}, handler: async (ctx) => {
  const headers = new Headers();
  return await betterAuth(createAuthOptions(ctx)).api.getSession({ headers });
} });
`,
    });
    expect(manual(r)).toEqual([expect.stringMatching(/makes a Better Auth of its own and calls it \(`betterAuth\(createAuthOptions\(ctx\)\)\.api\.getSession`\).*ctx\.authAdmin/)]);
    expect(config(r)).not.toContain("todo(");
  });

  it("the options it changes first still close the config", () => {
    const r = files(OPTIONS, { "relay.ts": relay("betterAuth(options)", "const options = createAuthOptions(ctx);\n    options.emailAndPassword.enabled = false;\n    ").replace("createAuth, ", "") });
    expect(manual(r, "auth-config")).toEqual([expect.stringMatching(/`options\.emailAndPassword\.enabled = false`, which changes the options/)]);
    expect(manual(r, "auth-api")).toHaveLength(1);
    expect(config(r)).toContain("todo(");
    const beside = files(OPTIONS, { "relay.ts": relay("betterAuth({ ...createAuthOptions(ctx), emailAndPassword: { enabled: false } })").replace("createAuth, ", "") });
    expect(manual(beside, "auth-config")).toEqual([expect.stringMatching(/`emailAndPassword`, given beside/)]);
    expect(config(beside)).toContain("todo(");
  });

  it("an instance that goes elsewhere: the function makes it, so what it does before counts", () => {
    const made = files(`${OPTIONS}const refuse = () => { throw new Error("closed"); };
export const createAuth = (ctx: GenericCtx<DataModel>) => {
  if (!ctx) refuse();
  const auth = betterAuth(createAuthOptions(ctx));
  void auth.api;
  return auth;
};
`);
    expect(manual(made, "auth-config")).toEqual([expect.stringMatching(/^2 statements of `createAuth` that run before.*line \d+: `if \(!ctx\) refuse\(\);`; line \d+: `void auth\.api;`/)]);
    expect(config(made)).toContain("todo(");
  });

  it("the statements before an options object are one item, with each one's line", () => {
    const r = files(`export const createAuthOptions = (ctx: GenericCtx<DataModel>) => {
  const allowed = new Set(["a.test"]);
  allowed.add("b.test");
  if (allowed.size > 1) throw new Error("closed");
  return { database: authComponent.adapter(ctx), emailAndPassword: { enabled: true }, plugins: [convex()] };
};
${CREATE}`);
    const items = manual(r, "auth-config");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatch(/^\d statements of `createAuthOptions` that run before Better Auth gets its options \(line \d+: .*allowed\.add\("b\.test"\);`; line \d+: `if \(allowed\.size > 1\)/);
    expect(config(r).match(/\n {2}void todo\(/g)).toHaveLength(1);
  });
});

/** The options with `disableSignUp` read from `lib/settings.ts`. */
const withSettings = (settings: string, more: Record<string, string> = {}, use = "closed()") =>
  files(`import { closed } from "./lib/settings";\n${OPTIONS.replace("enabled: true }", `enabled: true, disableSignUp: ${use} }`)}${CREATE}`, { "lib/settings.ts": settings, ...more });

describe("a module of the options that reads the environment", () => {
  it.each([
    ["the module-level env", 'import { env } from "../_generated/server";\nexport const limit = env.LIMIT;\nexport const closed = () => env["SIGN_UPS"] !== "open";\n', ["LIMIT", "SIGN_UPS"]],
    ["the module-level env, renamed", 'import { env as vars } from "../_generated/server";\ninterface Opts { env: string }\nexport const closed = (o?: Opts) => vars.SIGN_UPS !== (o?.env ?? "open");\n', ["SIGN_UPS"]],
    ["process.env", 'export const closed = () => process.env.SIGN_UPS !== "open" || process.env["LIMIT"] === "0";\n', ["LIMIT", "SIGN_UPS"]],
  ])("%s: carried, read in the function form, with a check that the Worker has them", async (_, settings, names) => {
    const r = withSettings(settings);
    expect(manual(r)).toEqual([]);
    expect(config(r)).toContain('import { closed } from "./lib/settings";');
    expect(config(r)).toContain("defineAuth((env) => {");
    expect(config(r)).toMatch(/if \(env\.EMBER_PROJECT !== undefined && process\.env\.EMBER_PROJECT === undefined\) \{\n {4}throw new Error/);
    expect(config(r)).not.toContain("todo(");
    expect(r.findings.filter((f) => f.severity === "info" && f.code === "auth-config" && names.every((n) => f.message.includes(`\`${n}\``)) && f.message.includes("lib/settings.ts"))).toHaveLength(1);
  });

  it("through another module, and directly in the options' file", () => {
    const deep = withSettings('import { signUps } from "./vars";\nexport const closed = () => signUps() !== "open";\n', { "lib/vars.ts": 'import { env } from "../_generated/server";\nexport const signUps = () => env.SIGN_UPS;\n' });
    expect(manual(deep)).toEqual([]);
    expect(config(deep)).toContain("lib/vars.ts reads the environment");
    const direct = files(`import { env } from "./_generated/server";\n${OPTIONS.replace("enabled: true }", 'enabled: true, disableSignUp: env.SIGN_UPS !== "open" }')}${CREATE}`);
    expect(manual(direct)).toEqual([]);
    expect(config(direct)).toContain('import { env } from "./_generated/server";');
    expect(config(direct)).toContain("defineAuth((authEnv) => {");
    expect(config(direct)).toContain('disableSignUp: env.SIGN_UPS !== "open"');
  });

  it("a plain module still gives the object form", () => {
    expect(config(withSettings("export const closed = () => false;\n"))).toContain("export default defineAuth({");
  });

  it.each([
    ["NODE_ENV", 'export const closed = () => process.env.NODE_ENV === "production";\n', /lib\/settings\.ts has `process\.env\.NODE_ENV` \(line 1\)/],
    ["CONVEX_*", 'import { env } from "../_generated/server";\nexport const closed = () => env.CONVEX_SITE_URL === "https://x.test";\n', /`env\.CONVEX_SITE_URL` \(line 2\)/],
    ["a computed name", 'const read = (n: string) => process.env[n];\nexport const closed = () => read("SIGN_UPS") !== "open";\n', /`process\.env\[n\]`/],
    ["the whole object", 'const { SIGN_UPS } = process.env;\nexport const closed = () => SIGN_UPS !== "open";\n', /process\.env/],
    ["the module-level env handed on", 'import { env } from "../_generated/server";\nconst read = (e: { SIGN_UPS?: string }) => e.SIGN_UPS;\nexport const closed = () => read(env as never) !== "open";\n', /`env as never`/],
    ["read in a class's extends", 'const make = (mode?: string) => class { open = mode === "test"; };\nclass Gate extends make(process.env.NODE_ENV) {}\nexport const closed = () => !new Gate().open;\n', /NODE_ENV/],
    ["re-exported", 'import { env } from "../_generated/server";\nexport { env };\nexport const closed = () => false;\n', /`env` \(line 2\)/],
    ["written", 'process.env.SIGN_UPS ??= "closed";\nexport const closed = () => process.env.SIGN_UPS !== "open";\n', /process\.env\.SIGN_UPS/],
    ["another part of process", 'export const closed = () => process.argv.length > 9;\n', /`process\.argv`/],
    ["import.meta", "export const closed = () => import.meta.url === \"x\";\n", /`import\.meta`/],
    ["more of _generated/server", 'import { env, query } from "../_generated/server";\nexport const ping = query({ args: {}, handler: async () => null });\nexport const closed = () => env.SIGN_UPS !== "open";\n', /imports \.\.\/_generated\/server/],
  ])("refused: %s", (_, settings, why) => {
    const r = withSettings(settings);
    expect(manual(r, "auth-config")).toEqual([expect.stringMatching(why)]);
    expect(config(r)).toMatch(/disableSignUp: todo\(/);
    expect(config(r)).not.toContain("lib/settings");
  });

  it("refused in the options' own file: a name Convex sets, or env handed on", () => {
    for (const use of ["env.NODE_ENV === \"production\"", "Object.keys(env).length > 0"]) {
      const r = files(`import { env } from "./_generated/server";\n${OPTIONS.replace("enabled: true }", `enabled: true, disableSignUp: ${use} }`)}${CREATE}`);
      expect(manual(r, "auth-config"), use).toHaveLength(1);
      expect(config(r)).toMatch(/disableSignUp: todo\(/);
    }
  });
});

/** The options with these plugins beside `convex()`. */
const withPlugins = (plugins: string, before = "", convex = "convex()") =>
  files(`import { jwt, magicLink } from "better-auth/plugins";\nimport type { BetterAuthPlugin } from "better-auth";\n${before}${OPTIONS.replace("[organization(), convex()]", `[${plugins}, ${convex}]`)}${CREATE}`);
const review = (r: MigrateResult) => r.findings.filter((f) => f.severity === "review" && f.code === "auth-config").map((f) => f.message);

describe("what Ember's resolveAuthOptions refuses never reaches ember/auth.config.ts", () => {
  it("the options Ember injects are the codemod's own list too", async () => {
    for (const o of INJECTED_OPTIONS) {
      const r = files(`${OPTIONS.replace("emailAndPassword", `${o === "database" ? "appName" : o}: process.env.X as never, emailAndPassword`)}${CREATE}`);
      expect(config(r), o).not.toMatch(new RegExp(`\\b${o}:`));
    }
  });

  it.each([
    ["jwt()", ""],
    ["(() => { const plugin = jwt(); return plugin; })()", ""],
    ["(() => jwt({}))()", ""],
    ["made()", "function made() { return jwt(); }\n"],
    ["mine", "const mine = jwt();\n"],
  ])("Better Auth's own %s is left out, with what differs as a review", async (plugin, before) => {
    const r = withPlugins(plugin, before);
    expect(manual(r)).toEqual([]);
    expect(review(r)).toEqual([expect.stringMatching(/`jwt\(\)` plugin is left out.*ember\.claims/)]);
    expect(config(r)).not.toContain("jwt");
    expect(config(r)).toContain("defineAuth({");
    // What codegen makes of it: Ember's own jwt(), once.
    expect(codegenOptions(await load(config(r))).plugins!.filter((p) => p.id === "jwt")).toHaveLength(1);
  });

  it("a lifetime moves to ember.jwtTtl; two that differ are for a person", () => {
    const r = withPlugins('jwt({ jwt: { expirationTime: "10m" } })');
    expect(manual(r)).toEqual([]);
    expect(config(r)).toContain('jwtTtl: "10m"');
    const two = withPlugins('jwt({ jwt: { expirationTime: "10m" } })', "", "convex({ jwtExpirationSeconds: 60 } as never)".replace(" as never", ""));
    expect(manual(two)).toEqual([expect.stringMatching(/different lifetimes/)]);
    expect(config(two)).toContain("todo(");
  });

  it.each([
    ["a payload, an issuer and keys of its own", 'jwt({ jwt: { definePayload: ({ user }) => ({ role: user.role }), issuer: "https://x.test", audience: "x" }, jwks: { rotationInterval: 3600 } })', /`jwt\.definePayload` \(line \d+\), `jwt\.issuer` \(line \d+\), `jwt\.audience` \(line \d+\), `jwks\.rotationInterval`/],
    ["options that are not in sight", "jwt(settings)", /its options \(line/],
    ["a schema", "jwt({ schema: {} })", /`schema` \(line/],
    ["a lifetime that is no duration", "jwt({ jwt: { expirationTime: new Date(0) } })", /`jwt\.expirationTime`/],
    ["made in a block and changed there", "(() => { const plugin = jwt({ jwks: { gracePeriod: 60 } }); delete (plugin.endpoints as Record<string, unknown>).getToken; return plugin; })()", /`jwks\.gracePeriod`.*`delete \(plugin\.endpoints as .*, which changes it/],
    ["changed through another name", "(() => { const plugin = jwt(); const e = plugin.endpoints; Object.assign(e, {}); return plugin; })()", /`Object\.assign\(e, \{\}\);`, which changes it/],
    ["spread into another object", "{ ...jwt(), hooks: {} }", /`hooks: \{\}`, which changes it/],
  ])("jwt() with %s: one manual item, and the file is closed", (_, plugin, what) => {
    const r = withPlugins(plugin, "const settings = JSON.parse('{}');\n");
    expect(manual(r)).toEqual([expect.stringMatching(what)]);
    expect(config(r)).toMatch(/\n {2}void todo\(".* of the jwt\(\) plugin \(auth\.ts:\d+\)"\);/);
    expect(config(r)).not.toMatch(/jwt\(\{|jwt\(settings|\bjwt\b.*from/);
  });

  it.each([
    ["(() => { let p: BetterAuthPlugin = magicLink({ sendMagicLink: async () => {} }); p = jwt(); return p; })()", ""],
    ["wrap(jwt())", "const wrap = <T,>(p: T): T => p;\n"],
    ["Object.assign(jwt(), {})", ""],
    ["(process.env.J ? jwt() : organization())", ""],
    ["{ ...organization(), id: \"jwt\" }", ""],
  ])("a plugin that cannot be told is not carried: %s", (plugin, before) => {
    const r = withPlugins(plugin, before);
    expect(manual(r, "auth-config").filter((m) => /did not move/.test(m))).toEqual([expect.stringMatching(/what it makes is not known here/)]);
    expect(config(r)).toMatch(/plugins: \[todo\(/);
  });

  it("the app's own plugin, or a package's made in a block, is carried as it is", () => {
    const own = withPlugins("vault()", 'const vault = () => ({ id: "vault" }) satisfies BetterAuthPlugin;\n');
    expect(config(own)).toContain("vault()");
    expect(config(own)).not.toContain("todo(");
    const block = withPlugins("(() => { const p = organization({ teams: { enabled: true } }); return p; })()");
    expect(manual(block)).toEqual([]);
    expect(config(block)).toContain("replicate: { organization: true }");
  });

  it("a plugin twice: the second is for a person", () => {
    const r = withPlugins("organization(), organization({ teams: { enabled: true } })");
    expect(manual(r, "auth-config")).toEqual([expect.stringMatching(/a second `organization\(\)` plugin did not move/)]);
    expect(config(r)).toContain("todo(");
  });

  it("jwt() in a list of another module closes the whole list", () => {
    const r = files(`import { base } from "./lib/plugins";\n${OPTIONS.replace("[organization(), convex()]", "base")}${CREATE}`, { "lib/plugins.ts": 'import { jwt } from "better-auth/plugins";\nexport const base = [jwt()];\n' });
    expect(manual(r, "auth-config").some((m) => /`plugins` did not move/.test(m))).toBe(true);
    expect(config(r)).toMatch(/plugins: todo\(/);
  });
});

describe("what is missing is a `todo()` of @freecorps/ember-auth that says whether it may add tables", () => {
  const todos = (r: MigrateResult) => [...config(r).matchAll(/odo\("(?:[^"\\]|\\.)*"(?:, "(\w+)")?\)/g)].map((m) => m[1]);

  it.each([
    ["an element of the plugins", () => withPlugins("wrap(organization())", "const wrap = <T,>(p: T): T => p;\n"), "plugin"],
    ["the whole list", () => files(`declare function list(): never[];\n${OPTIONS.replace("[organization(), convex()]", "list()")}${CREATE}`), "tables"],
    ["a value in a plugin's options", () => withPlugins('organization({ teams: { enabled: process.env.NODE_ENV === "test" } })'), "tables"],
    ["a user field", () => files(`${OPTIONS.replace("emailAndPassword", 'user: { additionalFields: { plan: { type: "string", required: process.env.NODE_ENV === "test" } } }, emailAndPassword')}${CREATE}`), "tables"],
    ["what is spread in", () => files(`declare const more: object;\n${OPTIONS.replace("emailAndPassword", "...more, emailAndPassword")}${CREATE}`), "tables"],
    ["an option that adds none", () => files(OPTIONS.replace("enabled: true }", 'enabled: true, disableSignUp: process.env.NODE_ENV === "test" }') + CREATE), undefined],
    ["a lifetime of jwt()", () => withPlugins('jwt({ jwt: { issuer: "x" } })'), undefined],
  ] as const)("%s", (_, make, adds) => {
    const r = make();
    expect(todos(r)).toEqual([adds]);
    expect(config(r)).toContain('import { defineAuth, todo } from "@freecorps/ember-auth";');
  });

  it("under another name where the options' file has a `todo` of its own; not imported when nothing is missing", async () => {
    const own = files(`const todo = "todo";\n${OPTIONS.replace("emailAndPassword: { enabled: true }", 'appName: todo, emailAndPassword: { enabled: process.env.NODE_ENV === "test" }')}${CREATE}`);
    expect(config(own)).toContain('import { defineAuth, todo as emberTodo } from "@freecorps/ember-auth";');
    await expect(load(config(own))).rejects.toThrow(/is missing process\.env\.NODE_ENV/);
    expect(config(files(OPTIONS + CREATE))).toContain('import { defineAuth } from "@freecorps/ember-auth";');
  });
});

describe("a table of the app named like one of Better Auth's", () => {
  const schema = (tables: string, before = "") => ({ "schema.ts": `import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\n${before}export default defineSchema({\n${tables}\n});\n` });
  const table = "defineTable({ name: v.string() })";
  const reserved = (r: MigrateResult) => r.findings.filter((f) => f.code === "reserved-table").map((f) => `${f.severity} ${f.file}:${f.line} ${/`(\w+)`/.exec(f.message)![1]}`);

  it("is a manual item that names the way out, by the list codegen checks", () => {
    const r = files(OPTIONS + CREATE, schema(`  member: ${table},\n  notes: ${table},\n  ...billing,`, `const subscription = ${table};\nconst billing = { subscription, invoices: ${table} };\n`));
    expect(reserved(r)).toEqual(["manual schema.ts:4 subscription", "manual schema.ts:6 member"]);
    expect(manual(r, "reserved-table")[0]).toMatch(/Rename the table and its uses .*rows need the new name too: `ember import convex`/);
    // Not renamed.
    expect(r.outputs["schema.ts"] ?? "").not.toMatch(/members?_|appMember/);
    for (const name of RESERVED_AUTH_TABLES) expect(reserved(files(OPTIONS + CREATE, schema(`  ${name}: ${table},`))), name).toHaveLength(1);
  });

  it("a name the options give one of its tables", () => {
    const r = files(OPTIONS.replace("emailAndPassword", 'user: { modelName: "people" }, emailAndPassword') + CREATE, schema(`  people: ${table},\n  persons: ${table},`));
    expect(reserved(r)).toEqual(["manual schema.ts:4 people"]);
  });

  it("negative: other names, a model's name inside a table, and an app without Better Auth", () => {
    expect(reserved(files(OPTIONS + CREATE, schema(`  members: ${table},\n  notes: defineTable({ member: v.object({ user: v.string() }) }).index("session", ["member"]),`)))).toEqual([]);
    expect(reserved(snippet(schema(`  member: ${table},\n  user: ${table},`)))).toEqual([]);
  });
});
