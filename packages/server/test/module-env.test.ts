// The module-level `env` of `./_generated/server` (#245, src/env.ts): checked reads, the host's source, and the
// `publicEnv` rule inside queries and mutations (their handlers, nested calls and triggers).
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import {
  createEngine,
  defineApp,
  defineSchema,
  defineTable,
  deterministicSection,
  envDeclarationOf,
  moduleEnv,
  mutationGeneric,
  queryGeneric,
  setEnvSource,
  v,
  type EnvOf,
} from "../src/index.ts";

const app = defineApp({
  env: { STRIPE_KEY: v.string(), APP_URL: v.string(), MODE: v.optional(v.union(v.literal("test"), v.literal("live"))) },
  publicEnv: ["APP_URL", "MODE"],
});
const env = moduleEnv(envDeclarationOf(app as never));

const schema = defineSchema({ tables: { notes: defineTable({ body: v.string() }) } });
const functions = {
  notes: {
    url: queryGeneric({ handler: () => env.APP_URL }),
    secret: queryGeneric({ handler: () => env.STRIPE_KEY }),
    binding: queryGeneric({ handler: () => env.SOME_BINDING }),
    nested: queryGeneric({ handler: (ctx: any) => ctx.runQuery("notes:secret" as never, {}) }),
    add: mutationGeneric({ handler: (ctx: any) => ctx.db.insert("notes", { body: String(env.APP_URL) }) }),
    leak: mutationGeneric({ handler: (ctx: any) => ctx.db.insert("notes", { body: String(env.STRIPE_KEY) }) }),
    spread: queryGeneric({ handler: () => Object.keys(env) }),
    // Membership tests answer without throwing (Gitar, #471): a non-public var is absent in a query.
    has: queryGeneric({ handler: () => ["STRIPE_KEY" in env, Object.hasOwn(env, "STRIPE_KEY"), "APP_URL" in env, Object.hasOwn(env, "APP_URL")] }),
  },
};

function engine(triggers?: Record<string, unknown>) {
  const e = createEngine({ schema, functions, driver: createNodeSqliteDriver(), ...(triggers ? { triggers } : {}) });
  e.migrate();
  return e;
}

afterEach(() => setEnvSource(null));

describe("defineApp({ publicEnv })", () => {
  it("names declared vars only, once each, and types them", () => {
    expect(app.publicEnv).toEqual(["APP_URL", "MODE"]);
    expect(defineApp({ env: { A: v.string() } }).publicEnv).toEqual([]);
    expect(() => defineApp({ env: { A: v.string() }, publicEnv: ["B" as never] })).toThrow(/publicEnv names "B", which env does not declare/);
    expect(() => defineApp({ env: { A: v.string() }, publicEnv: ["A", "A"] })).toThrow(/lists A twice/);
    expect(() => defineApp({ env: { A: v.string() }, publicEnv: "A" as never })).toThrow(/must be an array/);
    // @ts-expect-error: B is not declared in env (type-only: never called)
    const typeOnly = () => defineApp({ env: { A: v.string() }, publicEnv: ["B"] });
    void typeOnly;
    expectTypeOf<EnvOf<typeof app>>().toEqualTypeOf<{ STRIPE_KEY: string; APP_URL: string; MODE?: "test" | "live" }>();
  });

  it("prints as plain data (what codegen writes into _generated/server.js)", () => {
    const decl = envDeclarationOf(app as never);
    expect(JSON.parse(JSON.stringify(decl))).toEqual({
      env: {
        STRIPE_KEY: { shape: { kind: "string" }, optional: false },
        APP_URL: { shape: { kind: "string" }, optional: false },
        MODE: { shape: { kind: "union", members: [{ kind: "literal", value: "test" }, { kind: "literal", value: "live" }] }, optional: true },
      },
      publicEnv: ["APP_URL", "MODE"],
    });
  });
});

describe("module-level env", () => {
  it("reads the host's source, checks declared vars on read and passes the rest through", () => {
    setEnvSource(() => ({ STRIPE_KEY: "sk_1", APP_URL: "https://a.test", SOME_BINDING: 42 }));
    expect(env.STRIPE_KEY).toBe("sk_1");
    expect(env.MODE).toBeUndefined();
    expect(env.SOME_BINDING).toBe(42);
    expect(env.UNDECLARED).toBeUndefined();
    expect("APP_URL" in env).toBe(true);
    expect(Object.keys(env).sort()).toEqual(["APP_URL", "STRIPE_KEY"]);
    expect((env as { then?: unknown }).then).toBeUndefined();
    expect(() => {
      (env as Record<string, unknown>).STRIPE_KEY = "x";
    }).toThrow(TypeError);
  });

  it("throws EnvMissing for a missing or invalid declared var, on read", () => {
    setEnvSource(() => ({ APP_URL: "https://a.test", MODE: "prod" }));
    expect(() => env.STRIPE_KEY).toThrow(expect.objectContaining({ code: "EnvMissing", message: expect.stringMatching(/env STRIPE_KEY is not set: `ember env set STRIPE_KEY`/) }));
    expect(() => env.MODE).toThrow(expect.objectContaining({ code: "EnvMissing", message: expect.stringMatching(/env MODE is invalid/) }));
    expect(env.APP_URL).toBe("https://a.test");
    // Enumerating lists what reads without an error; membership does not validate (Gitar, #471).
    expect(Object.keys(env)).toEqual(["APP_URL"]);
    expect({ ...env }).toEqual({ APP_URL: "https://a.test" });
    expect(["MODE" in env, "STRIPE_KEY" in env]).toEqual([true, false]);
  });

  it("falls back to process.env without a source (codegen, Node)", () => {
    process.env.APP_URL = "https://from-process.test";
    try {
      expect(env.APP_URL).toBe("https://from-process.test");
    } finally {
      delete process.env.APP_URL;
    }
    // An undeclared env (the stub codegen writes before evaluating the code) checks nothing.
    expect(moduleEnv().STRIPE_KEY).toBe(process.env.STRIPE_KEY);
  });
});

describe("module-level env in queries and mutations", () => {
  const source = { STRIPE_KEY: "sk_1", APP_URL: "https://a.test", SOME_BINDING: {} };

  it("reads a publicEnv var; refuses any other read with EnvNotPublic", () => {
    setEnvSource(() => source);
    const e = engine();
    expect(e.runQuery("notes:url").value).toBe("https://a.test");
    expect(() => e.runQuery("notes:secret")).toThrow(
      expect.objectContaining({ code: "EnvNotPublic", data: { name: "STRIPE_KEY" }, message: expect.stringMatching(/query notes:secret read env STRIPE_KEY: .*publicEnv/) }),
    );
    expect(() => e.runQuery("notes:binding")).toThrow(expect.objectContaining({ code: "EnvNotPublic", data: { name: "SOME_BINDING" } }));
    expect(() => e.runQuery("notes:nested")).toThrow(expect.objectContaining({ code: "EnvNotPublic", message: expect.stringMatching(/query notes:secret/) }));
    expect(e.runQuery("notes:spread").value).toEqual(["APP_URL"]);
    expect(e.runQuery("notes:has").value).toEqual([false, false, true, true]);
    expect(e.runMutation("notes:add").changes).toHaveLength(1);
    expect(() => e.runMutation("notes:leak")).toThrow(expect.objectContaining({ code: "EnvNotPublic", message: expect.stringMatching(/mutation notes:leak/) }));
    // Outside (an action, module scope), after a refused read: every var again.
    expect(env.STRIPE_KEY).toBe("sk_1");
  });

  it("covers triggers, which run in the mutation", () => {
    setEnvSource(() => source);
    const e = engine({ notes: () => void env.STRIPE_KEY });
    expect(() => e.runMutation("notes:add")).toThrow(expect.objectContaining({ code: "EnvNotPublic" }));
  });

  it("a section restores the outer one, also when it throws", () => {
    setEnvSource(() => source);
    deterministicSection("mutation", "m", () => {
      expect(() => deterministicSection("query", "q", () => env.STRIPE_KEY)).toThrow(/query q read env STRIPE_KEY/);
      expect(() => env.STRIPE_KEY).toThrow(/mutation m read env STRIPE_KEY/);
    });
    expect(env.STRIPE_KEY).toBe("sk_1");
  });
});
