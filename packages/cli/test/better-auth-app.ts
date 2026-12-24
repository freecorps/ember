// Small Convex apps that use `@convex-dev/better-auth`, for the tests of `ember migrate convex`'s Better Auth rules.
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isEmberAuthConfig, resolveAuthConfig, type EmberAuthConfig } from "@freecorps/ember-auth";
import { expect } from "vitest";
import { migrateConvex, verifyMigration, type MigrateResult } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";

export const AUTH = fileURLToPath(new URL("../../auth", import.meta.url));
/** One folder per test file (they run at the same time). */
export const ROOT = join(TMP, `migrate-better-auth-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);

/** The component's version that an app here has unless it has a lockfile of its own: not the one installed in this repository. */
export const LOCK = '"@convex-dev/better-auth": ["@convex-dev/better-auth@0.12.7", "", {}],\n';
mkdirSync(ROOT, { recursive: true });
writeFileSync(join(ROOT, "bun.lock"), LOCK);

/** A project folder whose `better-auth` is the repository's. */
export function project(name: string): string {
  const dir = join(ROOT, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  symlinkSync(join(AUTH, "node_modules", "better-auth"), join(dir, "node_modules", "better-auth"));
  return dir;
}
export const verify = (out: string, noUnusedLocals = true) => verifyMigration(out, { compilerOptions: { customConditions: ["@freecorps/ember-source"], types: ["node"], noUnusedLocals } });

let seq = 0;
/** convex/http.ts as Better Auth's documentation has it. */
export const HTTP = 'import { httpRouter } from "convex/server";\nimport { authComponent, createAuth } from "./auth";\nconst http = httpRouter();\nauthComponent.registerRoutes(http, createAuth);\nexport default http;\n';
/** Converts an app; one with an `auth.ts` has its routes too, unless the test writes an `http.ts` of its own (`""`: none). */
export function snippet(files: Record<string, string>): MigrateResult {
  const dir = join(ROOT, `s${seq++}`, "convex");
  const routed = files["auth.ts"] && files["convex.config.ts"] && files["http.ts"] === undefined ? { "http.ts": HTTP } : {};
  for (const [f, text] of Object.entries({ ...routed, ...files })) {
    if (!text) continue;
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return migrateConvex({ src: dir, dryRun: true });
}
export const CONFIG = 'import { defineApp } from "convex/server";\nimport betterAuth from "@convex-dev/better-auth/convex.config";\nconst app = defineApp();\napp.use(betterAuth);\nexport default app;\n';
/** convex/auth.ts of a packaged install. */
export const setup = (o: { plugins?: string; client?: string; options?: string; more?: string } = {}) => `import { createClient, type AuthFunctions, type GenericCtx } from "@convex-dev/better-auth";
import { convex } from "@convex-dev/better-auth/plugins";
import { requireActionCtx } from "@convex-dev/better-auth/utils";
import { betterAuth } from "better-auth";
import { magicLink, organization } from "better-auth/plugins";
import { components, internal } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";

${o.client?.includes("authFunctions") ? "const authFunctions: AuthFunctions = internal.auth;\n" : ""}export const authComponent = createClient<DataModel>(components.betterAuth${o.client ? `, ${o.client}` : ""});
export const createAuth = (ctx: GenericCtx<DataModel>) =>
  betterAuth({
    database: authComponent.adapter(ctx),
    ${o.options ?? "emailAndPassword: { enabled: true },"}
    plugins: [${o.plugins ?? "organization(), "}convex()],
  });
${o.more ?? ""}`;
export const HEAD = 'import { action, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";\nimport { components } from "./_generated/api";\nimport { v } from "convex/values";\nimport { authComponent, createAuth } from "./auth";\n';
export const app = (code: string, o?: Parameters<typeof setup>[0]) => snippet({ "convex.config.ts": CONFIG, "auth.ts": setup(o), "a.ts": HEAD + code });
/** The findings of `a.ts` (or `file`) but info: `severity code`. */
export const found = (r: MigrateResult, file = "a.ts") => r.findings.filter((f) => f.file === file && f.severity !== "info").map((f) => `${f.severity} ${f.code}`);
export const message = (r: MigrateResult, code: string) => r.findings.find((f) => f.code === code && f.severity === "manual")!.message;
export const read = (op: string, args: string) => `ctx.runQuery(components.betterAuth.adapter.${op}, ${args})`;
export const inQuery = (e: string) => `export const f = query({ args: { a: v.string(), b: v.string() }, handler: async (ctx, args) => await ${e} });\n`;
export const inAction = (e: string) => `export const f = action({ args: { a: v.string(), b: v.string() }, handler: async (ctx, args) => await ${e} });\n`;
/** Runs a generated auth.config.ts that imports only ember-auth. */
let loads = 0;
export async function load(text: string, env: Record<string, string> = {}, more: Record<string, string> = {}): Promise<EmberAuthConfig> {
  const dir = project(`load${loads++}`);
  for (const [f, content] of Object.entries(more)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), content);
  }
  writeFileSync(join(dir, "auth.config.ts"), text);
  const mod = (await import(pathToFileURL(join(dir, "auth.config.ts")).href)) as { default: EmberAuthConfig };
  expect(isEmberAuthConfig(mod.default)).toBe(true);
  return resolveAuthConfig(mod.default, env) as EmberAuthConfig;
}
