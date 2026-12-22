// The converted ember/auth.config.ts whose modules read the environment by themselves (#238), in the real Auth Durable
// Object: `ember migrate convex` carries `process.env.NAME` and the module-level `env.NAME` because they have the
// Worker's variables there, and the file refuses to load in a Worker where they would be silently missing.
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWorker, type WorkerBuild } from "../src/build.ts";
import { codegen } from "../src/codegen/index.ts";
import { loadProject, type Project } from "../src/config.ts";
import { init } from "../src/init.ts";
import { startLocal } from "../src/local.ts";
import { migrateConvex } from "../src/migrate/index.ts";
import { CONFIG, HTTP } from "./better-auth-app.ts";
import { cleanup, TMP } from "./helpers.ts";

const SETTINGS = `import { env } from "../_generated/server";
export const atLoad = env.SIGN_UPS;
export const closed = () => env.SIGN_UPS !== "open" || process.env.LOCKED === "yes";
`;
const AUTH = `import { createClient, type GenericCtx } from "@convex-dev/better-auth";
import { convex } from "@convex-dev/better-auth/plugins";
import { betterAuth } from "better-auth";
import { components } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import { atLoad, closed } from "./lib/settings";
export const authComponent = createClient<DataModel>(components.betterAuth);
export const createAuth = (ctx: GenericCtx<DataModel>) => betterAuth({
  database: authComponent.adapter(ctx),
  emailAndPassword: { enabled: true, disableSignUp: closed() || atLoad === "never" },
  plugins: [convex()],
});
`;

let project: Project;
let build: WorkerBuild;
beforeAll(async () => {
  const dir = join(TMP, `auth-module-env-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  init({ dir, project: "chat", auth: true, force: true });
  project = loadProject(dir);
  const src = join(dir, "convex");
  mkdirSync(join(src, "lib"), { recursive: true });
  for (const [f, text] of Object.entries({ "convex.config.ts": CONFIG, "auth.ts": AUTH, "http.ts": HTTP, "lib/settings.ts": SETTINGS })) writeFileSync(join(src, f), text);
  const r = migrateConvex({ src, out: join(dir, "converted") });
  expect(r.findings.filter((f) => f.severity === "manual")).toEqual([]);
  mkdirSync(join(project.dir, "lib"), { recursive: true });
  for (const f of ["auth.config.ts", "lib/settings.ts"]) cpSync(join(dir, "converted", f), join(project.dir, f));
  const gen = await codegen(project);
  build = await buildWorker(project, { loaded: gen.loaded });
}, 60_000);
afterAll(() => {
  if (project) cleanup(project);
});

/** The status of a sign-up in a Worker with these variables. */
async function signUp(vars: Record<string, string>, compatibilityDate = project.config.compatibilityDate): Promise<number> {
  const { mf, url } = await startLocal({ ...project, config: { ...project.config, compatibilityDate } } as Project, build, { persist: false, vars });
  try {
    const res = await mf.dispatchFetch(new URL("/api/auth/sign-up/email", url), {
      method: "POST",
      body: JSON.stringify({ email: "ada@example.com", password: "correct horse battery", name: "Ada" }),
      headers: { "content-type": "application/json", origin: url.origin },
    });
    await res.text();
    return res.status;
  } finally {
    await mf.dispose();
  }
}

describe("the environment of a module of the converted ember/auth.config.ts", () => {
  it.each([
    ["open", { SIGN_UPS: "open" }, 200],
    ["closed by the module-level env", { SIGN_UPS: "closed" }, 400],
    ["closed by the module-level env, as it loads", { SIGN_UPS: "never" }, 400],
    ["closed by process.env", { SIGN_UPS: "open", LOCKED: "yes" }, 400],
    ["closed with nothing set", {}, 400],
  ] as const)("%s", async (_, vars, status) => {
    expect(await signUp(vars)).toBe(status);
  }, 30_000);

  it("before compatibility date 2025-04-01 a module reads no variable as it loads: nobody signs up", async () => {
    expect(await signUp({ SIGN_UPS: "open", LOCKED: "yes" }, "2025-03-31")).toBe(500);
    expect(await signUp({ SIGN_UPS: "open", LOCKED: "yes" }, "2025-04-01")).toBe(400);
  }, 30_000);
});
