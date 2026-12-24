// The table of a projection with `to: "global:main"` (#249, docs/design/projections.md §2.1) through codegen: typed in the modules
// and in `Doc`, with the note that it does not say whether it is complete, and in the manifest that a deploy's preflight sends.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codegen, type CodegenResult } from "../src/codegen/index.ts";
import type { Project } from "../src/config.ts";
import { emberMcpServer } from "../src/mcp/index.ts";
import { cleanup, sampleProject } from "./helpers.ts";

const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: { orders: defineTable({ amount: v.number() }) },
});
`;
const PROJECTIONS = `import { v } from "@freecorps/ember-server";
import { defineProjection } from "./_generated/server";

export const orgSummary = defineProjection("orgSummary", {
  from: ["orders"], shard: "org", version: 1,
  value: v.object({ open: v.number(), plan: v.nullable(v.string()), last: v.optional(v.int64()) }),
  orderBy: ["open"], to: "global:main", maxRows: 100,
  map: ({ db }) => ({ open: db.query("orders").collect().length, plan: null }),
});
export const quiet = defineProjection("quiet", { from: ["orders"], shard: "org", version: 1, value: v.object({ n: v.number() }), map: () => ({ n: 1 }) });
`;
const CONFIG = `import { defineApp } from "@freecorps/ember-server";
import { orgSummary, quiet } from "./projections";
export default defineApp({ projections: [orgSummary, quiet] });
`;
const BOARD = `import type { Doc, Id } from "./_generated/dataModel";
import { query } from "./_generated/server";

export const board = query({
  shard: "global",
  args: {},
  handler: (ctx) => {
    const top = ctx.db.query("projection:orgSummary").withIndex("by_open", (q) => q.gt("open", 0)).order("desc").take(50);
    const one: Doc<"projection:orgSummary"> | null = ctx.db.query("projection:orgSummary").withIndex("by_shard", (q) => q.eq("shard", "org:a")).first();
    const id: Id<"projection:orgSummary"> | undefined = one?._id;
    // @ts-expect-error it has no such field
    one?.nope;
    // @ts-expect-error a projection without \`to\` has no table
    ctx.db.query("projection:quiet");
    return { rows: top.map((r) => ({ shard: r.shard, open: r.open, plan: r.plan, last: r.last })), id };
  },
});
`;

/** What `tsc` says of the project's modules and of what codegen wrote. */
function tscErrors(project: Project): string[] {
  const program = ts.createProgram([join(project.dir, "board.ts"), join(project.dir, "ember.config.ts")], {
    strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true, customConditions: ["@freecorps/ember-source"], skipLibCheck: true, types: [], lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
  });
  return ts.getPreEmitDiagnostics(program).filter((d) => d.file?.fileName.startsWith(project.dir)).map((d) => `${d.file!.fileName.slice(project.dir.length)}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
}

describe("codegen: the table of a projection", () => {
  let project: Project;
  let result: CodegenResult;
  const gen = (f: string) => readFileSync(join(project.generatedDir, f), "utf8");
  const write = (f: string, text: string) => writeFileSync(join(project.dir, f), text);

  beforeAll(async () => {
    project = sampleProject("codegen-projections");
    write("schema.ts", SCHEMA);
    write("messages.ts", "export {};\n");
    write("crons.ts", 'import { cronJobs } from "@freecorps/ember-server";\nexport default cronJobs();\n');
    write("projections.ts", PROJECTIONS);
    write("ember.config.ts", CONFIG);
    write("board.ts", BOARD);
    result = await codegen(project);
  });
  afterAll(() => cleanup(project));

  it("is typed as a table where its projection has one, and says that it does not say `complete`", () => {
    expect(result.warnings).toEqual([]);
    expect(tscErrors(project)).toEqual([]);
    expect(result.contracts.get("board:board")!.replace(/\s+/g, " ")).toMatch(/rows: \{ shard: string; open: number; plan: string \| null; last: bigint \| undefined;? \}\[\]/);
    const model = gen("dataModel.d.ts");
    expect(model).toContain("The table does not say whether it is complete");
    expect(model).toMatch(/export type Doc<TableName extends TableNames \| ProjectionTableNames>/);
    expect(model).not.toContain("projection:quiet");
    expect(gen("server.d.ts")).toContain("DataModelFromSchema<typeof schema> & ProjectionDataModel;");
  });

  it("is in the manifest, which a preflight compares with the shards; the app's own tables stay as they were", () => {
    const tables = result.manifest.schema.tables as Record<string, { projection?: object; indexes: Array<{ name: string }> }>;
    expect(Object.keys(tables).filter((t) => !t.startsWith("_")).sort()).toEqual(["orders", "projection:orgSummary"]);
    expect(tables["projection:orgSummary"]).toMatchObject({ projection: { version: 1 }, indexes: [{ name: "by_shard" }, { name: "by_open" }] });
    expect(gen("dataModel.d.ts")).toMatch(/export type TableNames = keyof Documents & string;/);
  });

  it("coding agents are told that nobody writes it, and that rows may be missing", async () => {
    const guide = gen("ai/guidelines.md");
    expect(guide.slice(guide.indexOf("### `projection:orgSummary`"))).toMatch(/Read-only, in `global:main` alone .*Rows may be missing/);
    expect(guide.match(/Read-only/g)).toHaveLength(1);
    const answer = (await emberMcpServer(project, {}).handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "schema", arguments: {} } })) as { result: { content: Array<{ text: string }>; structuredContent: { tables: Array<{ name: string; readOnly?: true }> } } };
    expect(answer.result.content[0]!.text).toContain("projection:orgSummary (shard global, read-only)");
    expect(answer.result.structuredContent.tables.map((t) => [t.name, t.readOnly])).toEqual([["orders", undefined], ["projection:orgSummary", true]]);
  });

  it("a trigger on it is refused by name", async () => {
    write("triggers.ts", 'import { defineTriggers } from "@freecorps/ember-server";\nexport default defineTriggers({ "projection:orgSummary": () => {} } as never);\n');
    await expect(codegen(project)).rejects.toThrow(/ember\/triggers\.ts: .*projection:orgSummary/);
  });
});
