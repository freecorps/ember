// The public example of @convex-dev/migrations 0.3.9 over `/convex` (#239): its functions (./convex-example, unchanged but
// for the imports and async/await) and its tests, `example.test.ts` and `reset.test.ts` of the same folder and commit
// (Convex, Inc., Apache License 2.0, ./convex-example/LICENSE), over `convexTest`. What changed in the tests: the component
// is installed by the app instead of `component.register(t)`, and what `t.run` runs is synchronous.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createFunctionHandle, getFunctionName, unsafeRef } from "@freecorps/ember-server";
import { convexTest } from "@freecorps/ember-testing/convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runToCompletion, type MigrationFunctionReference } from "../src/convex.ts";
import { components, internal } from "./convex-example/_generated/api.ts";
import * as example from "./convex-example/example.ts";
import schema from "./convex-example/schema.ts";
import component from "../src/test.ts";

const { migrations } = example;
const setOptionalField = migrations.define({
  table: "myTable",
  migrateOne: (_ctx, doc) => {
    if (doc.requiredField === "fail") throw new Error("intentional failure");
    return { optionalField: "migrated" };
  },
});

/** The code without comment lines, imports, async/await and spacing. */
const normal = (code: string) =>
  code
    .replace(/^\/\/ .*\n/gm, "")
    .replace(/^import[\s\S]*?;\n/gm, "")
    .replace(/^ *\/\/ @ts-expect-error .*\n/gm, "")
    .replace(/db\.patch\("\w+", /g, "db.patch(") // Ember's takes the id alone
    .replace(/\b(?:async|await)\s+/g, "")
    .replace(/Promise<([\w[\]]+)>/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

test("example.ts is the public example's code", () => {
  // `normal` of the original (the URL in the file's header), hashed.
  const port = readFileSync(new URL("./convex-example/example.ts", import.meta.url), "utf8");
  expect(createHash("sha256").update(normal(port)).digest("hex")).toBe("9f44dcacd57ed9891181b8aae36f06fc758764edded71fc2234dadcf55e6f63c");
});

let t: ReturnType<typeof convexTest>;
beforeEach(() => {
  vi.useFakeTimers();
  t = convexTest(schema, { example, fns: { setOptionalField } });
  component.register(t);
});
afterEach(() => {
  t.close();
  vi.useRealTimers();
});

type Row = { _id: string; requiredField: string; optionalField?: string; unionField: string | number };
const rows = () => t.run((ctx) => ctx.db.query("myTable").collect() as unknown as Row[]);

describe("example", () => {
  test("test setDefaultValue migration", async () => {
    await t.mutation(internal.example.seed, { count: 10 });
    const docs = await rows();
    expect(docs).toHaveLength(10);
    expect(docs.some((doc) => doc.optionalField === undefined)).toBe(true);
    await t.run((ctx) => void runToCompletion(ctx, components.migrations, internal.example.setDefaultValue, { batchSize: 2 }));
    const after = await rows();
    expect(after).toHaveLength(10);
    expect(after.every((doc) => doc.optionalField !== undefined)).toBe(true);
  });

  test("test failingMigration", async () => {
    await t.mutation(internal.example.seed, { count: 10 });
    await expect(t.run((ctx) => void runToCompletion(ctx, components.migrations, internal.example.failingMigration))).rejects.toThrow("This migration fails after the first");
  });

  test("runner runs one batch at a time and resumes from its saved cursor", async () => {
    await t.mutation(internal.example.seed, { count: 10 });
    for (const processed of [2, 4]) {
      await t.mutation(internal.example.runAll, { batchSize: 2, oneBatchOnly: true });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const [status] = await t.run((ctx) => migrations.getStatus(ctx, { migrations: [internal.example.setDefaultValue] }));
      expect(status!.processed).toBe(processed);
      expect(status!.isDone).toBe(false);
      expect(status!.state).not.toBe("inProgress");
      expect((await rows()).filter((doc) => doc.optionalField === "default")).toHaveLength(processed / 2);
    }
  });

  test("runner with oneBatchOnly does not start the next migration", async () => {
    await t.mutation(internal.example.seed, { count: 1 });
    await t.mutation(internal.example.runAll, { batchSize: 2, oneBatchOnly: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const statuses = await t.query(internal.example.getStatus, {});
    const own = getFunctionName(internal.example.setDefaultValue);
    expect(statuses.find((status) => status.name === own)).toMatchObject({ processed: 1, isDone: true, state: "success" });
    expect(statuses.filter((status) => status.name !== own).every((status) => status.state === "unknown")).toBe(true);
  });

  test.each([undefined, false])("runner continues scheduling when oneBatchOnly is %s", async (oneBatchOnly) => {
    await t.mutation(internal.example.seed, { count: 10 });
    await t.mutation(internal.example.runAll, { batchSize: 2, oneBatchOnly });
    const [status] = await t.run((ctx) => migrations.getStatus(ctx, { migrations: [internal.example.setDefaultValue] }));
    expect(status).toMatchObject({ processed: 2, state: "inProgress" });
  });

  test("runOne no-ops when the migration is already in progress", async () => {
    await t.mutation(internal.example.seed, { count: 10 });
    const first = await t.run((ctx) => migrations.runOne(ctx, internal.example.setDefaultValue, { batchSize: 2 }));
    expect(first?.state).toBe("inProgress");
    expect(first?.processed).toBe(2);
    const second = await t.run((ctx) => migrations.runOne(ctx, internal.example.setDefaultValue, { batchSize: 2 }));
    expect(second?.state).toBe("inProgress");
    expect(second?.processed).toBe(first?.processed);
  });

  test("runSerially no-ops when the first migration is already in progress", async () => {
    await t.mutation(internal.example.seed, { count: 10 });
    const first = await t.run((ctx) => migrations.runOne(ctx, internal.example.setDefaultValue, { batchSize: 2 }));
    expect(first?.state).toBe("inProgress");
    const second = await t.run((ctx) => migrations.runSerially(ctx, [internal.example.setDefaultValue, internal.example.validateRequiredField]));
    expect(second?.name).toBe(getFunctionName(internal.example.setDefaultValue));
    expect(second?.state).toBe("inProgress");
    expect(second?.processed).toBe(first?.processed);
  });

  test("runSerially no-ops when a later migration in the series is in progress", async () => {
    await t.mutation(internal.example.seed, { count: 10 });
    const started = await t.run((ctx) => migrations.runOne(ctx, internal.example.setDefaultValue, { batchSize: 2 }));
    expect(started?.state).toBe("inProgress");
    const result = await t.run((ctx) => migrations.runSerially(ctx, [internal.example.clearField, internal.example.setDefaultValue]));
    expect(result?.name).toBe(getFunctionName(internal.example.setDefaultValue));
    expect(result?.state).toBe("inProgress");
    // The first migration in the series never ran (else its state would exist).
    const [clearFieldStatus] = await t.run((ctx) => migrations.getStatus(ctx, { migrations: [internal.example.clearField] }));
    expect(clearFieldStatus!.state).toBe("unknown");
    expect(clearFieldStatus!.isDone).toBe(false);
  });

  test("test migrating with function handle", async () => {
    await t.mutation(internal.example.seed, { count: 10 });
    expect((await rows()).some((doc) => doc.optionalField === undefined)).toBe(true);
    await t.run((ctx) => {
      const fnHandle = createFunctionHandle(internal.example.setDefaultValue);
      runToCompletion(ctx, components.migrations, fnHandle as never, { name: getFunctionName(internal.example.setDefaultValue), batchSize: 2 });
    });
    const after = await rows();
    expect(after).toHaveLength(10);
    expect(after.every((doc) => doc.optionalField !== undefined)).toBe(true);
  });

  // Not in the example's own tests: its whole series, to the migration that fails.
  test("postDeploy runs the series in order, and stops at the one that fails", async () => {
    await t.mutation(internal.example.seed, { count: 5 });
    await t.run((ctx) => void ctx.db.insert("myTable", { requiredField: "", unionField: 7 }));
    await t.mutation(internal.example.postDeploy, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const statuses = await t.query(internal.example.getStatus, {});
    expect(statuses.map((s) => [s.name.split(":")[1], s.state, s.processed])).toEqual([
      ["failingMigration", "failed", 1],
      ["convertUnionField", "success", 6],
      ["validateRequiredField", "success", 1],
      ["setDefaultValue", "success", 6],
    ]);
    expect(await rows()).toMatchObject([...Array(5).fill({}), { requiredField: "<unknown>", optionalField: "default", unionField: "7" }]);
  });
});

describe("reset", () => {
  const ref = unsafeRef("fns:setOptionalField") as unknown as MigrationFunctionReference;
  const run = (options: { reset?: boolean; cursor?: string | null } = {}) => t.run((ctx) => migrations.runOne(ctx, ref, options));
  const status = async () => (await t.run((ctx) => migrations.getStatus(ctx, { migrations: [ref] })))[0];

  beforeEach(async () => {
    vi.setSystemTime(1000);
    const id = await t.run((ctx) => ctx.db.insert("myTable", { requiredField: "fail", unionField: "ok" }));
    expect(await run()).toMatchObject({ state: "failed", cursor: null, processed: 0, latestStart: 1000, isDone: false });
    expect((await rows())[0]!.optionalField).toBeUndefined();
    await t.run((ctx) => void ctx.db.patch(id, { requiredField: "ok" }));
    vi.setSystemTime(2000);
  });

  test.each([
    { label: "reset:true", options: { reset: true } },
    { label: "cursor:null", options: { cursor: null } },
  ])("explicit $label after first-batch failure refreshes latestStart", async ({ options }) => {
    const result = await run(options);
    expect((await rows())[0]!.optionalField).toBe("migrated");
    expect(await status()).toEqual(result);
    expect(result).toMatchObject({ state: "success", isDone: true, processed: 1, latestStart: 2000 });
  });

  test("ordinary resume after first-batch failure preserves latestStart", async () => {
    const result = await run();
    expect(result).toMatchObject({ state: "success", isDone: true, processed: 1, latestStart: 1000 });
    expect(await status()).toEqual(result);
    expect((await rows())[0]!.optionalField).toBe("migrated");
  });
});
