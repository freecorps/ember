/**
 * `ember.replicate.subscription` of ember/auth.config.ts (#235, docs/design/auth-commands.md §10): the copied table is
 * typed for queries and `ember/triggers.ts`, and a runtime whose resync would delete the copies is refused. No Miniflare:
 * codegen and the build only. The plugin is `@better-auth/stripe`'s model alone (the package is not in this workspace).
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWorker, runtimeSubscriptionReplica } from "../src/build.ts";
import { codegen } from "../src/codegen/index.ts";
import { loadProject, type Project } from "../src/config.ts";
import { init } from "../src/init.ts";
import { verifyMigration } from "../src/migrate/index.ts";
import { cleanup, TMP } from "./helpers.ts";

const CONFIG = (subscription = "true", advanced = "") => `import { defineAuth } from "@freecorps/ember-auth";
import { organization } from "@freecorps/ember-auth/plugins";

const text = { type: "string", required: false } as const;
const stripe = () => ({
  id: "stripe",
  schema: { subscription: { fields: { plan: { type: "string", required: true }, referenceId: { type: "string", required: true }, status: { type: "string", required: true }, stripeCustomerId: text, stripeSubscriptionId: text } } },
}) as const;

export default defineAuth({
  emailAndPassword: { enabled: true },${advanced}
  plugins: [organization(), stripe()],
  ember: { replicate: { organization: true, subscription: ${subscription} } },
});
`;
const TRIGGERS = `import { defineTriggers } from "./_generated/server";

export default defineTriggers({
  "auth:subscription": (ctx, change) => {
    const status: string | undefined = change.newDoc?.status;
    if (status === "past_due") ctx.db.query("auth:subscription").withIndex("by_status_plan", (q) => q.eq("status", status)).first();
  },
});
`;

let project: Project;
const write = (file: string, text: string) => writeFileSync(join(project.dir, file), text);
const build = () => buildWorker(project, { outDir: join(project.stateDir, "build", "worker-subscription") });

beforeAll(() => {
  const dir = join(TMP, `auth-subscription-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  init({ dir, project: "chat", auth: true, force: true });
  project = loadProject(dir);
  write("auth.config.ts", CONFIG('{ indexes: { by_status_plan: ["status", "plan"] } }'));
  write("triggers.ts", TRIGGERS);
});
afterAll(() => {
  if (project) cleanup(project);
});

describe("ember.replicate.subscription in auth.config.ts", () => {
  it("auth:subscription is typed, in a trigger and in a query by the app's own index", async () => {
    await codegen(project);
    const v = await verifyMigration(project.dir, { root: project.root, compilerOptions: { customConditions: ["@freecorps/ember-source"], types: ["node"] } });
    expect(v.codegenError).toBeUndefined();
    expect(v.diagnostics).toEqual([]);
  });

  it("codegen refuses the trigger without the option, and the option with integer ids", async () => {
    try {
      write("auth.config.ts", CONFIG("false"));
      await expect(codegen(project)).rejects.toThrow(/auth:subscription/);
      write("auth.config.ts", CONFIG("true", '\n  advanced: { database: { generateId: "serial" } },'));
      await expect(codegen(project)).rejects.toThrow(/ember\.replicate\.subscription does not work with integer ids/);
    } finally {
      write("auth.config.ts", CONFIG('{ indexes: { by_status_plan: ["status", "plan"] } }'));
    }
  });

  it("integer ids are text in the generated types, a row's own and those it refers to (#765)", async () => {
    try {
      write("auth.config.ts", CONFIG("false", '\n  advanced: { database: { generateId: "serial" } },'));
      write("triggers.ts", `import { defineTriggers } from "./_generated/server";
import type { AuthDocuments } from "./_generated/dataModel";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
export const text: [Equal<AuthDocuments["auth:user"]["id"], string>, Equal<AuthDocuments["auth:session"]["userId"], string>] = [true, true];

export default defineTriggers({
  "auth:member": (ctx, change) => {
    const copy = change.newDoc!;
    const same: [Equal<(typeof copy)["id"], string>, Equal<(typeof copy)["organizationId"], string>] = [true, true];
    if (same[0]) ctx.db.query("auth:organization").withIndex("by_source_id", (q) => q.eq("id", copy.organizationId)).first();
  },
});
`);
      await codegen(project);
      const v = await verifyMigration(project.dir, { root: project.root, compilerOptions: { customConditions: ["@freecorps/ember-source"], types: ["node"] } });
      expect([v.codegenError, v.diagnostics]).toEqual([undefined, []]);
    } finally {
      write("auth.config.ts", CONFIG('{ indexes: { by_status_plan: ["status", "plan"] } }'));
      write("triggers.ts", TRIGGERS);
    }
  });

  it("the build refuses a runtime that does not copy them (no marker in its package.json), only while the app asks", async () => {
    expect(runtimeSubscriptionReplica(project.dir)).toBe(true);
    await build();
    const runtime = join(project.root, "node_modules", "@freecorps", "ember-runtime");
    mkdirSync(runtime, { recursive: true });
    try {
      writeFileSync(join(runtime, "package.json"), JSON.stringify({ name: "@freecorps/ember-runtime", version: "0.10.0", ember: { directoryProtocol: 1, authShards: 1, sessionEvents: 1 } }));
      expect(runtimeSubscriptionReplica(project.dir)).toBe(false);
      await expect(build()).rejects.toThrow(/ember\.replicate\.subscription needs an @freecorps\/ember-runtime that copies subscriptions/);
      write("auth.config.ts", CONFIG("false"));
      write("triggers.ts", TRIGGERS.replaceAll("auth:subscription", "auth:organization").replace("change.newDoc?.status", "change.newDoc?.name").replace(/\.withIndex\(.*\)\.first/, ".first"));
      await expect(build().then(() => "built", (e: Error) => e.message)).resolves.not.toMatch(/subscription/);
    } finally {
      rmSync(runtime, { recursive: true, force: true });
    }
  });
});
