/**
 * `ember.replicate.events.session` of ember/auth.config.ts (#235, docs/design/auth-commands.md §9): codegen checks the subscriber, the
 * generated entry tells the Worker (which never loads the config for it), and a runtime that would deliver nothing is
 * refused. No Miniflare: codegen and the build only.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWorker, runtimeSessionEvents } from "../src/build.ts";
import { codegen } from "../src/codegen/index.ts";
import { loadProject, type Project } from "../src/config.ts";
import { init } from "../src/init.ts";
import { verifyMigration } from "../src/migrate/index.ts";
import { cleanup, TMP } from "./helpers.ts";

const CONFIG = (fn = "onEvent") => `import { defineAuth } from "@freecorps/ember-auth";
import { internal } from "./_generated/api";

export default defineAuth({
  emailAndPassword: { enabled: true },
  ember: {
    claims: () => ({ plan: "free" as "free" | "paid" }),
    replicate: { events: { session: { to: (s) => \`user:\${s.userId}\`, fn: internal.sessions.${fn} } } },
  },
});
`;
const SESSIONS = `import { authSessionEvent, v } from "@freecorps/ember-server";
import { internalMutation, internalQuery, mutation } from "./_generated/server";

export const onEvent = internalMutation({
  args: authSessionEvent,
  handler: (_ctx, e) => {
    if (e.kind === "sessionsResync") return void e.sessions?.map((s) => s.id);
    if (e.kind !== "userGone") return void e.session?.id;
  },
});
export const open = mutation({ args: authSessionEvent, handler: () => {} });
export const read = internalQuery({ args: authSessionEvent, handler: () => null });
export const part = internalMutation({ args: { kind: v.string(), userId: v.string() }, handler: () => {} });
export const more = internalMutation({ args: { ...authSessionEvent, tenant: v.string() }, handler: () => {} });
export const loose = internalMutation({ handler: () => {} });
`;

let project: Project;
const write = (file: string, text: string) => writeFileSync(join(project.dir, file), text);
const entry = () => readFileSync(join(project.stateDir, "build", "worker-sessions", "entry.mjs"), "utf8");
const build = () => buildWorker(project, { outDir: join(project.stateDir, "build", "worker-sessions") });
const runtime = () => join(project.root, "node_modules", "@freecorps", "ember-runtime");

beforeAll(() => {
  const dir = join(TMP, `auth-session-events-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  init({ dir, project: "chat", auth: true, force: true });
  project = loadProject(dir);
  write("auth.config.ts", CONFIG());
  write("sessions.ts", SESSIONS);
});
afterAll(() => {
  if (project) cleanup(project);
});

describe("ember.replicate.events.session in auth.config.ts", () => {
  it("a config that names its subscriber by reference generates and type-checks, its claims typed too, without a warning", async () => {
    const r = await codegen(project);
    expect(r.warnings.filter((w) => /sessions?:|auth\.config/.test(w))).toEqual([]);
    expect(readFileSync(join(project.generatedDir, "claims.d.ts"), "utf8")).toContain('plan?: "free" | "paid"');
    const v = await verifyMigration(project.dir, { root: project.root, compilerOptions: { customConditions: ["@freecorps/ember-source"], types: ["node"] } });
    expect(v.codegenError).toBeUndefined();
    expect(v.diagnostics).toEqual([]);
  });

  it("codegen refuses a subscriber that is not an internal mutation taking authSessionEvent", async () => {
    try {
      for (const [fn, why] of [
        ["nope", /events\.session\.fn is unknown function "sessions:nope"/],
        ["open", /is sessions:open \(public mutation\): a subscriber is an internalMutation/],
        ["read", /is sessions:read \(internal query\)/],
        ["part", /sessions:part, which must take authSessionEvent .*it lacks session, sessions, reason, truncated/],
        ["loose", /sessions:loose, which must take authSessionEvent .*it lacks kind, userId/],
        ["more", /sessions:more, which must take authSessionEvent .*it requires tenant/],
      ] as const) {
        write("auth.config.ts", CONFIG(fn));
        await expect(codegen(project), fn).rejects.toThrow(why);
      }
    } finally {
      write("auth.config.ts", CONFIG());
    }
  });

  it("warns when the subscriber's module never names sessionsResync", async () => {
    write("sessions.ts", SESSIONS.replaceAll("sessionsResync", "create"));
    try {
      const w = (await codegen(project)).warnings.filter((x) => x.includes("sessionsResync"));
      expect(w).toEqual([expect.stringMatching(/^sessions:onEvent gets the session events .*Replace what you hold of the user with event\.sessions/)]);
    } finally {
      write("sessions.ts", SESSIONS);
    }
  });

  it("the entry tells the Worker, only while the app subscribes", async () => {
    await build();
    expect(entry()).toMatch(/const auth = emberAuthLazy\(.*, sessionEvents: true \}\);/);
    write("auth.config.ts", 'import { defineAuth } from "@freecorps/ember-auth";\nexport default defineAuth({ emailAndPassword: { enabled: true } });\n');
    try {
      await build();
      expect(entry()).toContain("const auth = emberAuthLazy(");
      expect(entry()).not.toContain("sessionEvents");
    } finally {
      write("auth.config.ts", CONFIG());
    }
  });

  it("refuses a runtime that does not deliver them (no marker in its package.json)", async () => {
    expect(runtimeSessionEvents(project.dir)).toBe(true);
    mkdirSync(runtime(), { recursive: true });
    try {
      writeFileSync(join(runtime(), "package.json"), JSON.stringify({ name: "@freecorps/ember-runtime", version: "0.10.0", ember: { directoryProtocol: 1, authShards: 1 } }));
      expect(runtimeSessionEvents(project.dir)).toBe(false);
      await expect(build()).rejects.toThrow(/ember\.replicate\.events needs an @freecorps\/ember-runtime that delivers session events/);
    } finally {
      rmSync(runtime(), { recursive: true, force: true });
    }
  });
});
