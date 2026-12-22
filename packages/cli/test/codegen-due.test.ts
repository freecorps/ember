// Due indexes, codegen side (docs/design/due-indexes.md §2.2, §13 slice 1): `dueArgs` in `_generated/server` typed by
// the DataModel, the manifest's `due` entries, the handler-exists and exact-args checks, and the per-table handler type
// through the generated `internal` references (a handler of another table fails `tsc`, naming the table and index).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codegen } from "../src/codegen/index.ts";
import type { Project } from "../src/config.ts";
import { cleanup, sampleProject } from "./helpers.ts";

const schema = (fn = "internal.sessions.expire", extra = "") => `import { defineSchema, defineTable, unsafeRef, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";

export default defineSchema({
  tables: {
    messages: defineTable({ channel: v.string(), author: v.string(), body: v.string(), edited: v.optional(v.boolean()) }).index("by_channel", ["channel"]),
    sessions: defineTable({ userId: v.string(), expiresAt: v.optional(v.number()) })
      .index("by_expiresAt", ["expiresAt"])
      .due("expiresAt", ${fn}, { batch: 50 }),${extra}
  },
});
`;

const SESSIONS = `import { v } from "@freecorps/ember-server";
import { dueArgs, internalMutation, mutation, query } from "./_generated/server";

export const expire = internalMutation({
  args: dueArgs("sessions"),
  handler: (ctx, { ids, now }) => {
    for (const id of ids) ctx.db.patch(id, { expiresAt: undefined });
    void now;
  },
});
export const lease = internalMutation({
  args: dueArgs("sessions"),
  handler: (ctx, { ids }) => ({ leaseJob: ctx.scheduler.runAfter(0, "sessions:expire", { ids, now: 0 }) }),
});
export const purgeMessages = internalMutation({ args: dueArgs("messages"), handler: (ctx, { ids }) => ids.forEach((id) => ctx.db.delete(id)) });
export const publicExpire = mutation({ args: dueArgs("sessions"), handler: () => {} });
export const read = query({ args: dueArgs("sessions"), handler: () => null });
export const stringIds = internalMutation({ args: { ids: v.array(v.string()), now: v.number() }, handler: () => {} });
export const extraArg = internalMutation({ args: { ...dueArgs("sessions"), reason: v.string() }, handler: () => {} });
export const optionalExtra = internalMutation({ args: { ...dueArgs("sessions"), reason: v.optional(v.string()) }, handler: () => {} });
export const noArgs = internalMutation({ handler: () => {} });
`;

function tscErrors(project: Project, file: string) {
  const program = ts.createProgram([join(project.root, file)], {
    strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true, customConditions: ["@freecorps/ember-source"], skipLibCheck: true, types: [], lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
  });
  const sf = program.getSourceFile(join(project.root, file))!;
  return ts.getPreEmitDiagnostics(program).filter((d) => d.file?.fileName === sf.fileName).map((d) => ({
    line: d.file!.getLineAndCharacterOfPosition(d.start!).line + 1,
    text: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
  }));
}

describe("codegen: due indexes", () => {
  let project: Project;
  beforeAll(() => {
    project = sampleProject("codegen-due");
    writeFileSync(join(project.dir, "sessions.ts"), SESSIONS);
  });
  afterAll(() => cleanup(project));

  it("warns on a runtime that does not deliver due rows (no marker in its package.json)", async () => {
    writeFileSync(join(project.dir, "schema.ts"), schema());
    const old = join(project.root, "node_modules", "@freecorps", "ember-runtime");
    expect(existsSync(old)).toBe(false);
    mkdirSync(old, { recursive: true });
    try {
      writeFileSync(join(old, "package.json"), JSON.stringify({ name: "@freecorps/ember-runtime", version: "0.0.1", ember: { directoryProtocol: 1 } }));
      expect((await codegen(project)).warnings.filter((w) => w.includes("does not deliver them"))).toHaveLength(1);
    } finally {
      rmSync(old, { recursive: true, force: true });
    }
  });

  it("writes the bindings in the manifest and dueArgs in _generated/server", async () => {
    writeFileSync(join(project.dir, "schema.ts"), schema());
    const r = await codegen(project);
    const due = (r.manifest.schema.tables.sessions as { due?: unknown[] }).due;
    expect(due).toEqual([{ index: "by_expiresAt", field: "expiresAt", batch: 50, fn: "sessions:expire", binding: expect.stringMatching(/^sessions\.by_expiresAt#[0-9a-f]{8}$/) }]);
    expect("due" in (r.manifest.schema.tables.messages as object)).toBe(false);
    // This repo's runtime delivers due rows (its package.json marker): nothing to warn about.
    expect(r.warnings.filter((w) => w.includes("does not deliver them"))).toEqual([]);
    expect(JSON.parse(readFileSync(join(project.generatedDir, "manifest.json"), "utf8")).schema.tables.sessions.due).toEqual(due);
    expect(readFileSync(join(project.generatedDir, "server.js"), "utf8")).toMatch(/^\s+dueArgs,$/m);
    expect(readFileSync(join(project.generatedDir, "server.d.ts"), "utf8")).toContain("export declare const dueArgs: DueArgsBuilder<DataModel>;");
    // The handlers typecheck against the generated types (dueArgs("sessions") gives Id<"sessions">[]).
    expect(tscErrors(project, "ember/sessions.ts")).toEqual([]);
    expect(tscErrors(project, "ember/schema.ts")).toEqual([]);
    // An optional extra argument and a lease result are accepted.
    writeFileSync(join(project.dir, "schema.ts"), schema("internal.sessions.optionalExtra"));
    await expect(codegen(project)).resolves.toBeDefined();
    writeFileSync(join(project.dir, "schema.ts"), schema("internal.sessions.lease"));
    await codegen(project);
    expect(tscErrors(project, "ember/schema.ts")).toEqual([]);
  });

  it("refuses a handler that does not exist, is not an internal mutation, or does not take exactly dueArgs(table)", async () => {
    const at = "schema.ts: table sessions, index by_expiresAt: .due()";
    const refused = async (fn: string) => {
      writeFileSync(join(project.dir, "schema.ts"), schema(fn));
      return codegen(project).then(
        () => "no error",
        (e: Error) => e.message,
      );
    };
    expect(await refused("internal.sessions.nope")).toBe(`${at} runs unknown function "sessions:nope"`);
    expect(await refused("internal.sessions.publicExpire")).toBe(`${at} runs sessions:publicExpire (public mutation): a due handler is an internalMutation`);
    expect(await refused("internal.sessions.read")).toBe(`${at} runs sessions:read (public query): a due handler is an internalMutation`);
    const exact = `${at} runs sessions:X, which must take exactly dueArgs("sessions") ({ ids: Id<"sessions">[]; now: number }), but`;
    expect(await refused("internal.sessions.stringIds")).toBe(`${exact.replace("X", "stringIds")} its ids is string[]`);
    expect(await refused("internal.sessions.purgeMessages")).toBe(`${exact.replace("X", "purgeMessages")} its ids is Id<"messages">[]`);
    expect(await refused("internal.sessions.extraArg")).toBe(`${exact.replace("X", "extraArg")} it also requires reason`);
    expect(await refused("internal.sessions.noArgs")).toBe(`${exact.replace("X", "noArgs")} it declares no args`);
    // `unsafeRef` is checked the same way.
    expect(await refused(`unsafeRef<"mutation">("sessions:gone")`)).toMatch(/runs unknown function "sessions:gone"/);
  });

  it("types the handler per table: another table's handler fails tsc, naming the table and index", async () => {
    writeFileSync(join(project.dir, "schema.ts"), schema());
    await codegen(project);
    // Bind messages' handler to sessions, and add a messages binding with sessions' handler (not regenerated:
    // codegen would refuse them; tsc must too).
    const wrong = schema("internal.sessions.purgeMessages");
    writeFileSync(join(project.dir, "schema.ts"), wrong);
    const errs = tscErrors(project, "ember/schema.ts");
    // defineSchema has two overloads, so tsc reports "No overload matches" on the call; the text names the table and index.
    const callLine = wrong.split("\n").findIndex((l) => l.includes("defineSchema({")) + 1;
    expect(errs.map((e) => e.line), JSON.stringify(errs)).toEqual([callLine]);
    expect(errs[0]!.text).toMatch(/"\.due\(\) handler of table sessions does not take exactly dueArgs\(\\"sessions\\"\)": "by_expiresAt"/);
    // A public mutation or a query is refused by .due() itself.
    for (const fn of ["api.sessions.read", "api.sessions.publicExpire"]) {
      writeFileSync(join(project.dir, "schema.ts"), schema(fn).replace('import { internal } from "./_generated/api";', 'import { api, internal } from "./_generated/api";'));
      expect(tscErrors(project, "ember/schema.ts").length).toBeGreaterThan(0);
    }
    writeFileSync(join(project.dir, "schema.ts"), schema());
  });
});

// A component with its own due binding (outside ember/, like an npm package), installed as "lz".
const LEASES = `import { componentBuilders, defineComponent, defineSchema, defineTable, dueArgs, unsafeRef, v } from "@freecorps/ember-server";

const schema = defineSchema({
  tables: { leases: defineTable({ until: v.optional(v.number()) }).index("by_until", ["until"]).due("until", unsafeRef<"mutation">("lib:expire"), { batch: 10 }) },
});
const { internalMutation } = componentBuilders<typeof schema, {}>();

export const leases = defineComponent({
  name: "leases",
  schema,
  functions: { lib: { expire: internalMutation({ args: dueArgs("leases"), handler: (ctx, { ids }) => ids.forEach((id) => ctx.db.delete(id)) }) } },
});
`;

describe("codegen: due indexes in components", () => {
  let project: Project;
  beforeAll(() => {
    project = sampleProject("codegen-due-components");
    mkdirSync(join(project.root, "components"), { recursive: true });
    writeFileSync(join(project.root, "components", "leases.ts"), LEASES);
    writeFileSync(join(project.dir, "ember.config.ts"), `import { defineApp } from "@freecorps/ember-server";\nimport { leases } from "../components/leases";\n\nexport default defineApp().use(leases, { name: "lz" });\n`);
  });
  afterAll(() => cleanup(project));

  const appSchema = (table: string) => `import { defineSchema, defineTable, unsafeRef, v } from "@freecorps/ember-server";

export default defineSchema({
  tables: { notes: defineTable({ text: v.string() }), ${table} },
});
`;

  it("checks a component's binding against its own install and logical table", async () => {
    writeFileSync(join(project.dir, "schema.ts"), appSchema(""));
    const r = await codegen(project);
    const due = (r.manifest.schema.tables["lz$leases"] as { due?: unknown[] }).due;
    expect(due).toEqual([{ index: "by_until", field: "until", batch: 10, fn: "@lz/lib:expire", binding: expect.stringMatching(/^lz\$leases\.by_until#[0-9a-f]{8}$/) }]);
  });

  it("refuses an app table bound to a component's handler, even one over a table of the same logical name", async () => {
    writeFileSync(
      join(project.dir, "schema.ts"),
      appSchema(`leases: defineTable({ until: v.optional(v.number()) }).index("by_until", ["until"]).due("until", unsafeRef<"mutation">("@lz/lib:expire"))`),
    );
    await expect(codegen(project)).rejects.toThrow(
      'schema.ts: table leases, index by_until: .due() runs @lz/lib:expire, a function of component lz, but the table belongs to the app: a due handler is a function of the table\'s own app or component',
    );
  });
});

