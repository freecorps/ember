// `ember migrate convex` on Better Auth (#238): which code makes the options and which only runs an instance made of
// them, the environment read by the modules the options use, and what those options may hold that Ember refuses.
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import type { MigrateResult } from "../src/migrate/index.ts";
import { CONFIG, ROOT, snippet } from "./better-auth-app.ts";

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
    expect(config(r)).not.toContain("notPorted");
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
    expect(config(r)).not.toContain("notPorted");
  });

  it("the options it changes first still close the config", () => {
    const r = files(OPTIONS, { "relay.ts": relay("betterAuth(options)", "const options = createAuthOptions(ctx);\n    options.emailAndPassword.enabled = false;\n    ").replace("createAuth, ", "") });
    expect(manual(r, "auth-config")).toEqual([expect.stringMatching(/`options\.emailAndPassword\.enabled = false`, which changes the options/)]);
    expect(manual(r, "auth-api")).toHaveLength(1);
    expect(config(r)).toContain("notPorted(");
    const beside = files(OPTIONS, { "relay.ts": relay("betterAuth({ ...createAuthOptions(ctx), emailAndPassword: { enabled: false } })").replace("createAuth, ", "") });
    expect(manual(beside, "auth-config")).toEqual([expect.stringMatching(/`emailAndPassword`, given beside/)]);
    expect(config(beside)).toContain("notPorted(");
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
    expect(config(made)).toContain("notPorted(");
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
    expect(config(r).match(/\n {2}notPorted\(/g)).toHaveLength(1);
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
    expect(config(r)).not.toContain("notPorted");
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
    ["re-exported", 'import { env } from "../_generated/server";\nexport { env };\nexport const closed = () => false;\n', /`env` \(line 2\)/],
    ["written", 'process.env.SIGN_UPS ??= "closed";\nexport const closed = () => process.env.SIGN_UPS !== "open";\n', /process\.env\.SIGN_UPS/],
    ["another part of process", 'export const closed = () => process.argv.length > 9;\n', /`process\.argv`/],
    ["import.meta", "export const closed = () => import.meta.url === \"x\";\n", /`import\.meta`/],
    ["more of _generated/server", 'import { env, query } from "../_generated/server";\nexport const ping = query({ args: {}, handler: async () => null });\nexport const closed = () => env.SIGN_UPS !== "open";\n', /imports \.\.\/_generated\/server/],
  ])("refused: %s", (_, settings, why) => {
    const r = withSettings(settings);
    expect(manual(r, "auth-config")).toEqual([expect.stringMatching(why)]);
    expect(config(r)).toMatch(/disableSignUp: notPorted\(/);
    expect(config(r)).not.toContain("lib/settings");
  });

  it("refused in the options' own file: a name Convex sets, or env handed on", () => {
    for (const use of ["env.NODE_ENV === \"production\"", "Object.keys(env).length > 0"]) {
      const r = files(`import { env } from "./_generated/server";\n${OPTIONS.replace("enabled: true }", `enabled: true, disableSignUp: ${use} }`)}${CREATE}`);
      expect(manual(r, "auth-config"), use).toHaveLength(1);
      expect(config(r)).toMatch(/disableSignUp: notPorted\(/);
    }
  });
});
