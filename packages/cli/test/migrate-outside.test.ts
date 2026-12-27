// `ember migrate convex` and the server modules an app keeps outside `convex/` (#238, src/migrate/outside.ts): what
// reaches Convex is converted into a copy under `ember/_server/`, by the same rules as the folder's own modules; plain
// code stays where it is; what cannot be told is a manual item. The apps are written here, and the first one goes
// through `ember codegen` and tsc.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { discover } from "../src/modules.ts";
import { checkLibraries, migrateConvex, type MigrateOptions, type MigrateResult } from "../src/migrate/index.ts";
import { CONFIG, project, ROOT, verify } from "./better-auth-app.ts";

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

type Files = Record<string, string>;
let seq = 0;
/** Writes a project (paths from its root) and returns its folder. */
function write(files: Files, dir = project(`o${seq++}`)): string {
  for (const [f, text] of Object.entries({ "package.json": "{}", "convex/schema.ts": SCHEMA, ...files })) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
}
const convert = (files: Files, o: Partial<MigrateOptions> = {}): MigrateResult => migrateConvex({ src: join(write(files), "convex"), dryRun: true, ...o });
const of = (r: MigrateResult, code: string) => r.findings.filter((f) => f.code === code);
/** The findings but the one that says a module was copied. */
const rest = (r: MigrateResult) => r.findings.filter((f) => f.severity !== "info" && f.code !== "outside-module").map((f) => `${f.severity} ${f.code} ${f.file}:${f.line}`);
const copies = (r: MigrateResult) => r.files.filter((f) => f.from && f.status !== "skipped").map((f) => `${f.from} → ${f.file}`);

const SCHEMA = 'import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ notes: defineTable({ title: v.string(), owner: v.string() }).index("by_owner", ["owner"]) });\n';
const LIST = (from: string) => `import { query } from "./_generated/server";\nimport { v } from "convex/values";\nimport { notesOf } from "${from}";\nexport const list = query({ args: { owner: v.string() }, handler: async (ctx, args) => await notesOf(ctx, args.owner) });\n`;
const HELPER = (server: string) => `import type { QueryCtx } from "${server}";\nexport async function notesOf(ctx: QueryCtx, owner: string) {\n  return await ctx.db.query("notes").withIndex("by_owner", (q) => q.eq("owner", owner)).collect();\n}\n`;

describe("an app with its server code beside convex/", () => {
  const files: Files = {
    "convex/convex.config.ts": CONFIG,
    "convex/auth.ts": 'export { authComponent, createAuth } from "../backend/auth/options";\n',
    "convex/http.ts": 'import { httpRouter } from "convex/server";\nimport { authComponent, createAuth } from "./auth";\nconst http = httpRouter();\nauthComponent.registerRoutes(http, createAuth);\nexport default http;\n',
    "convex/notes.ts": `import { mutation, query } from "./_generated/server";
import { v } from "convex/values";
import { requireMember } from "../backend/access";
import { notesOf } from "../backend/notes";
import { titleOf } from "../shared/title";
export { archive } from "../backend/jobs";
export const list = query({ args: { org: v.string(), owner: v.string() }, handler: async (ctx, args) => {
  await requireMember(ctx, args.org);
  return (await notesOf(ctx, args.owner)).map((n) => titleOf(n.title));
} });
export const add = mutation({ args: { title: v.string(), owner: v.string() }, handler: async (ctx, args) => await ctx.db.insert("notes", { title: titleOf(args.title), owner: args.owner }) });
`,
    "backend/auth/options.ts": `import { createClient, type GenericCtx } from "@convex-dev/better-auth";
import { convex } from "@convex-dev/better-auth/plugins";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { components } from "../../convex/_generated/api";
import type { DataModel } from "../../convex/_generated/dataModel";
import { APP_NAME } from "../../shared/brand";

export const authComponent = createClient<DataModel>(components.betterAuth);
export const createAuth = (ctx: GenericCtx<DataModel>) =>
  betterAuth({
    appName: APP_NAME,
    database: authComponent.adapter(ctx),
    emailAndPassword: { enabled: true },
    plugins: [organization(), convex()],
  });
`,
    "backend/access.ts": `import { ConvexError } from "convex/values";
import { components } from "../convex/_generated/api";
import type { QueryCtx } from "../convex/_generated/server";
import { authComponent } from "../convex/auth";

export async function requireMember(ctx: QueryCtx, organizationId: string) {
  const user = await authComponent.getAuthUser(ctx);
  const member = await ctx.runQuery(components.betterAuth.adapter.findOne, {
    model: "member",
    where: [{ field: "organizationId", value: organizationId }, { field: "userId", value: user._id }],
  });
  if (!member) throw new ConvexError({ code: "FORBIDDEN" });
}
`,
    "backend/notes/index.ts": HELPER("../../convex/_generated/server"),
    // Two files of one name.
    "backend/jobs/index.ts": 'export { archive } from "./notes";\n',
    "backend/jobs/notes.ts": `import { v } from "convex/values";
import { mutation } from "../../convex/_generated/server";
import { titleOf } from "../../shared/title";
export const archive = mutation({ args: { id: v.id("notes") }, handler: async (ctx, args) => {
  const note = await ctx.db.get(args.id);
  if (note) await ctx.db.patch(args.id, { title: titleOf("archived: " + note.title) });
} });
/** Exported here and nowhere in convex/: not a function of the app. */
export const purge = mutation({ args: {}, handler: async (ctx) => { for (const n of await ctx.db.query("notes").collect()) await ctx.db.delete(n._id); } });
`,
    "shared/title.ts": "export const titleOf = (title: string) => title.trim();\n",
    "shared/brand.ts": 'export const APP_NAME = "Notes";\n',
  };
  let dir: string;
  let r: MigrateResult;
  beforeAll(() => {
    dir = write(files);
    r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
  });

  it("copies what reaches Convex under _server/, by its path in the project, and leaves plain code where it is", () => {
    expect(copies(r)).toEqual([
      "../backend/access.ts → _server/backend/access.ts",
      "../backend/jobs/index.ts → _server/backend/jobs/index.ts",
      "../backend/jobs/notes.ts → _server/backend/jobs/notes.ts",
      "../backend/notes/index.ts → _server/backend/notes/index.ts",
    ]);
    expect(r.outputs["notes.ts"]).toContain('import { requireMember } from "./_server/backend/access";');
    expect(r.outputs["notes.ts"]).toContain('import { titleOf } from "../shared/title";');
    expect(r.outputs["_server/backend/jobs/notes.ts"]).toContain('import { mutation } from "../../../_generated/server";');
    expect(r.outputs["_server/backend/jobs/notes.ts"]).toContain('import { titleOf } from "../../../../shared/title";');
    // All it has is in auth.config.ts.
    expect(r.files.find((f) => f.from === "../backend/auth/options.ts")).toMatchObject({ file: "_server/backend/auth/options.ts", status: "skipped" });
    // …and nothing is written for it, so it counts no change.
    expect(r.files.filter((f) => f.status === "skipped").map((f) => f.changes)).toEqual(r.files.filter((f) => f.status === "skipped").map(() => ({})));
    for (const text of Object.values(r.outputs)) expect(text).not.toMatch(/["'](\.\.\/)+convex/);
  });

  it("the folder's rules apply to them: options, clients, reads, helpers that take a ctx", () => {
    expect(rest(r).filter((x) => x.startsWith("manual"))).toEqual([]);
    const config = r.outputs["auth.config.ts"]!;
    expect(config).toContain("from ../backend/auth/options.ts (");
    expect(config).toContain('import { APP_NAME } from "../shared/brand";');
    expect(config).toContain("emailAndPassword: { enabled: true }");
    expect(config).toContain("replicate: { organization");
    const access = r.outputs["_server/backend/access.ts"]!;
    expect(access).toContain("export function requireMember(ctx: QueryCtx, organizationId: string)");
    expect(access).toContain('authCopyFindOne(ctx, "member", { userId: user._id }, { organizationId: organizationId })');
    expect(access).toContain('from "../../errors"');
    expect(r.outputs["_server/backend/notes/index.ts"]).toContain("export function notesOf(");
    expect(r.outputs["notes.ts"]).toContain("requireMember(ctx, args.org);");
    expect(r.outputs["notes.ts"]).not.toContain("await");
  });

  it("a finding names the original and its line, and says that there are two copies", () => {
    expect(of(r, "outside-module").map((f) => `${f.severity} ${f.file}`)).toEqual(["access.ts", "auth/options.ts", "jobs/index.ts", "jobs/notes.ts", "notes/index.ts"].map((f) => `review ../backend/${f}`));
    expect(of(r, "outside-module")[1]!.message).toMatch(/all it has is in ember\/auth\.config\.ts now/);
    expect(of(r, "outside-module")[0]!.message).toMatch(/_server\/backend\/access\.ts.*The original was not changed/);
    expect(r.findings.map((f) => f.file).filter((f) => f.includes("_server"))).toEqual([]);
    expect(of(r, "auth-user").map((f) => `${f.file}:${f.line}`)).toEqual(["../backend/access.ts:7"]);
    expect(r.errors[0]!.sites).toEqual(["../backend/access.ts:12"]);
    expect(r.report).toContain("### `_server/backend/access.ts` (converted from `../backend/access.ts`)");
  });

  it("never changes the original", () => {
    for (const [f, text] of Object.entries(files)) expect(readFileSync(join(dir, f), "utf8"), f).toBe(text);
  });

  it("is the same on a second run", () => {
    const again = migrateConvex({ src: join(dir, "convex"), dryRun: true });
    expect(again.outputs).toEqual(r.outputs);
    expect(again.findings).toEqual(r.findings);
  });

  it("passes ember codegen and tsc; nothing of a copy is registered but what convex/ exports", async () => {
    expect(discover(join(dir, "ember")).modules.map((m) => m.path).filter((p) => p.includes("_server"))).toEqual([]);
    const v = await verify(join(dir, "ember"));
    expect(v).toEqual({ codegenWarnings: [], diagnostics: [] });
    const { functions } = JSON.parse(readFileSync(join(dir, "ember/_generated/manifest.json"), "utf8")) as { functions: Array<{ name: string }> };
    expect(functions.map((f) => f.name).sort()).toEqual(["notes:add", "notes:archive", "notes:list"]);
  }, 60_000);
});

describe("which modules are copied", () => {
  it("one that reaches Convex only through another; a cycle", () => {
    const r = convert({ "convex/a.ts": LIST("../lib/a"), "lib/a.ts": 'import "./b";\nexport * from "./c";\nexport const x = 1;\n', "lib/b.ts": 'import { x } from "./a";\nexport const y = () => x;\n', "lib/c.ts": HELPER("../convex/_generated/server") });
    expect(copies(r)).toEqual(["../lib/a.ts → _server/lib/a.ts", "../lib/b.ts → _server/lib/b.ts", "../lib/c.ts → _server/lib/c.ts"]);
    expect(rest(r)).toEqual([]);
    expect(r.outputs["a.ts"]).toContain("=> notesOf(ctx, args.owner)");
  });

  it("by a module of the folder it imports, and by a type; a type adds no item of its own", () => {
    const r = convert({
      "convex/lib/limit.ts": "export const LIMIT = 10;\n",
      "convex/a.ts": 'import { query } from "./_generated/server";\nimport { limit } from "../lib/limit";\nimport type { Note } from "../lib/types";\nexport const f = query({ args: {}, handler: async (ctx): Promise<Note[]> => await ctx.db.query("notes").take(limit) });\n',
      "lib/limit.ts": 'import { LIMIT } from "../convex/lib/limit";\nexport const limit = LIMIT;\n',
      "lib/types.ts": 'import type { Doc } from "../convex/_generated/dataModel";\nexport type Note = Doc<"notes">;\nexport const run = () => fetch("https://example.com");\n',
    });
    expect(copies(r)).toEqual(["../lib/limit.ts → _server/lib/limit.ts", "../lib/types.ts → _server/lib/types.ts"]);
    expect(r.outputs["_server/lib/limit.ts"]).toContain('from "../../lib/limit"');
    expect(r.outputs["_server/lib/types.ts"]).toContain('import type { Doc } from "../../_generated/dataModel";');
    expect(rest(r)).toEqual([]);
  });

  it("negative: plain code, a package, assets, and what only imports a client", () => {
    const files = {
      "convex/a.ts": 'import { query } from "./_generated/server";\nimport { x } from "../lib/plain";\nimport { z } from "zod";\nimport data from "../lib/data.json";\nimport { hook } from "../lib/client";\nexport const f = query({ args: {}, handler: async () => x + String(z) + data + hook });\n',
      "lib/plain.ts": 'export { y as x } from "./more";\n',
      "lib/more.ts": "export const y = 1;\n",
      "lib/data.json": "{}",
      "lib/client.ts": 'import { useQuery } from "convex/react";\nexport const hook = useQuery;\n',
    };
    const r = convert(files);
    expect(copies(r)).toEqual([]);
    expect(rest(r)).toEqual([]);
    expect(r.outputs["a.ts"]).toContain(files["convex/a.ts"].split("\n").slice(1, 5).join("\n"));
  });

  it("negative: one that only a test, a config or a component's folder imports", () => {
    const helper = HELPER("../convex/_generated/server");
    const use = 'import { notesOf } from "../lib/a";\nexport const x = notesOf;\n';
    const r = convert({
      "convex/a.test.ts": use,
      "convex/vitest.config.ts": use,
      "convex/counter/convex.config.ts": 'import { defineComponent } from "convex/server";\nexport default defineComponent("counter");\n',
      "convex/counter/fns.ts": use.replace("../lib", "../../lib"),
      "lib/a.ts": helper,
    });
    expect(copies(r)).toEqual([]);
    // Once a function imports it too, the test follows.
    const both = convert({ "convex/a.test.ts": use, "convex/b.ts": LIST("../lib/a"), "lib/a.ts": helper });
    expect(copies(both)).toEqual(["../lib/a.ts → _server/lib/a.ts"]);
    expect(both.outputs["a.test.ts"]).toContain('from "./_server/lib/a"');
  });

  it("a folder of the app's own called _server keeps its name", () => {
    const r = convert({ "convex/_server/x.ts": "export const x = 1;\n", "convex/a.ts": LIST("../lib/a"), "lib/a.ts": HELPER("../convex/_generated/server") });
    expect(copies(r)).toEqual(["../lib/a.ts → _emberServer/lib/a.ts"]);
  });

  it('"use node" and Node built-ins follow the folder\'s rule', () => {
    const node = (server: string) => `"use node";\nimport { createHash } from "node:crypto";\nimport { internalAction } from "${server}";\nexport const hash = internalAction({ args: {}, handler: async () => createHash("sha256").digest("hex") });\n`;
    const r = convert({ "convex/own.ts": node("./_generated/server"), "convex/a.ts": 'export { hash } from "../lib/hash";\n', "lib/hash.ts": node("../convex/_generated/server") });
    expect(of(r, "use-node").map((f) => [f.file, f.line, f.severity])).toEqual([["../lib/hash.ts", 1, "review"], ["own.ts", 1, "review"]]);
    const body = (text: string) => text.split("\n").slice(3).join("\n");
    expect(body(r.outputs["_server/lib/hash.ts"]!)).toBe(body(node("")));
    expect(r.libraries.findings.find((f) => f.module === "node:crypto")!.files).toEqual(["own.ts", "../lib/hash.ts"]);
  });

  it("the library check reads the copies", () => {
    const dir = write({ "convex/a.ts": LIST("../lib/a"), "lib/a.ts": `import sharp from "sharp";\n${HELPER("../convex/_generated/server")}export const s = sharp;\n` });
    expect(checkLibraries(join(dir, "convex")).blocking.map((f) => [f.module, f.files])).toEqual([["sharp", ["../lib/a.ts"]]]);
  });
});

describe("tsconfig paths", () => {
  const tsconfig = JSON.stringify({ compilerOptions: { paths: { "@/*": ["./*"], "~lib": ["./lib/a.ts"] } } });
  const lib = 'import type { QueryCtx } from "@/convex/_generated/server";\nimport { own } from "@/convex/own";\nimport { plain } from "@/lib/plain";\nexport async function notesOf(ctx: QueryCtx, owner: string) {\n  return await ctx.db.query("notes").withIndex("by_owner", (q) => q.eq("owner", owner + own + plain)).collect();\n}\n';
  const more = { "convex/own.ts": 'export const own = "";\n', "lib/plain.ts": 'export const plain = "";\n' };

  it.each([
    ["of the root", "tsconfig.json"],
    ["of the folder", "convex/tsconfig.json"],
  ])("%s: an alias to converted code becomes relative, one to plain code stays in the folder's files", (_, at) => {
    const text = at === "tsconfig.json" ? tsconfig : JSON.stringify({ compilerOptions: { paths: { "@/*": ["../*"], "~lib": ["../lib/a.ts"] } } });
    const r = convert({ [at]: text, "tsconfig.json": tsconfig, ...more, "lib/a.ts": lib, "convex/a.ts": `${LIST("~lib").replace("./_generated", "@/convex/_generated")}export { own } from "@/convex/own";\nexport { plain } from "@/lib/plain";\n` });
    expect(copies(r)).toEqual(["../lib/a.ts → _server/lib/a.ts"]);
    expect(rest(r)).toEqual([]);
    const a = r.outputs["a.ts"]!;
    expect(a).toContain('import { query } from "./_generated/server";');
    expect(a).toContain('import { notesOf } from "./_server/lib/a";');
    expect(a).toContain('export { own } from "./own";');
    expect(a).toContain('export { plain } from "@/lib/plain";');
    expect(a).toContain("=> notesOf(ctx, args.owner)");
    const copy = r.outputs["_server/lib/a.ts"]!;
    expect(copy).toContain('import type { QueryCtx } from "../../_generated/server";');
    expect(copy).toContain('import { own } from "../../own";');
    expect(copy).toContain('import { plain } from "../../../lib/plain";');
  });

  it("Better Auth's options read an aliased module as the app's: one that reads what only Convex sets is not carried", () => {
    const options = 'import { createClient } from "@convex-dev/better-auth";\nimport { betterAuth } from "better-auth";\nimport { components } from "./_generated/api";\nimport { NAME } from "@/shared/brand";\nexport const authComponent = createClient(components.betterAuth);\nexport const createAuth = (ctx: any) => betterAuth({ appName: NAME, database: authComponent.adapter(ctx), emailVerification: { sendOnSignUp: NAME === "x" } });\n';
    const run = (brand: string) => convert({ "tsconfig.json": tsconfig, "convex/convex.config.ts": CONFIG, "convex/auth.ts": options, "shared/brand.ts": brand }).outputs["auth.config.ts"]!;
    expect(run('export const NAME = "x";\n')).toContain('import { NAME } from "../shared/brand";');
    expect(run('export const NAME = process.env.NAME ?? "x";\n')).toContain("../shared/brand.ts reads the environment");
    const closed = run('export const NAME = process.env.CONVEX_SITE_URL ?? "x";\n');
    expect(closed).not.toContain("shared/brand");
    expect(closed).toContain("todo(");
    // Through a barrel, what it names is another package's: it is the barrel that would be imported.
    expect(run('export { version as NAME } from "typescript";\nexport const at = process.env.CONVEX_CLOUD_URL;\n')).toContain("todo(");
  });

  it("negative: an alias that names nothing is a manual item; one into another package is that package's", () => {
    const r = convert({
      "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./*"], "@acme/db": ["./packages/db/index.ts"] } } }),
      "convex/a.ts": LIST("@/lib/gone"),
      "convex/b.ts": 'export { x } from "@acme/db";\n',
      "packages/db/package.json": "{}",
      "packages/db/index.ts": 'export { x } from "../../convex/x";\n',
    });
    expect(copies(r)).toEqual([]);
    expect(of(r, "outside-import").map((f) => `${f.severity} ${f.file}:${f.line}`)).toEqual(["manual a.ts:3"]);
    expect(r.files.find((f) => f.file === "b.ts")!.status).toBe("unchanged");
  });
});

describe("what is left to a person", () => {
  const helper = HELPER("../convex/_generated/server");
  const outside = (r: MigrateResult) => of(r, "outside-import").map((f) => `${f.severity} ${f.file}:${f.line}`);

  it("an import that names no file, in the folder, in a copy and in plain code", () => {
    const r = convert({ "convex/a.ts": LIST("../lib/a") + 'export * from "./gone";\n', "lib/a.ts": `${helper}export * from "./gone";\nexport { p } from "./plain";\n`, "lib/plain.ts": 'export * from "./gone";\nexport const p = 1;\n' });
    expect(outside(r)).toEqual(["manual ../lib/a.ts:5", "manual ../lib/plain.ts:1", "manual a.ts:5"]);
    expect(of(r, "outside-import")[0]!.message).toMatch(/^`export \* from "\.\/gone";`: no file has that name/);
    expect(r.outputs["_server/lib/a.ts"]).toContain('export * from "../../../lib/gone";');
  });

  it("a module of another package or outside the project, when it reaches Convex; plain code there stays", () => {
    const files = { "convex/a.ts": LIST("../packages/db/a"), "convex/b.ts": 'export { p } from "../packages/db/plain";\n', "packages/db/package.json": "{}", "packages/db/plain.ts": "export const p = 1;\n", "packages/db/a.ts": HELPER("../../convex/_generated/server") };
    const r = convert(files);
    expect(copies(r)).toEqual([]);
    expect(outside(r)).toEqual(["manual a.ts:3"]);
    expect(of(r, "outside-import")[0]!.message).toMatch(/\.\.\/packages\/db\/a\.ts belongs to another package/);
    expect(r.outputs["a.ts"]).toContain('from "../packages/db/a"');
    // The project is the nearest folder with a package.json.
    const dir = write({ "app/package.json": "{}", "app/convex/schema.ts": SCHEMA, "app/convex/a.ts": LIST("../../lib/a"), "lib/a.ts": HELPER("../app/convex/_generated/server") });
    const up = migrateConvex({ src: join(dir, "app/convex"), dryRun: true });
    expect([copies(up), outside(up)]).toEqual([[], ["manual a.ts:3"]]);
  });

  it("import() and require() of a module that is not converted, or of an expression; negative: of plain or converted code", () => {
    const act = (body: string) => `import { action } from "./_generated/server";\nexport const f = action({ args: {}, handler: async () => {\n  ${body}\n} });\n`;
    expect(outside(convert({ "convex/a.ts": act('return await import("../lib/a");'), "lib/a.ts": helper }))).toEqual(["manual a.ts:3"]);
    expect(outside(convert({ "convex/a.ts": act('return require("../lib/a");'), "lib/a.ts": helper }))).toEqual(["manual a.ts:3"]);
    expect(outside(convert({ "convex/a.ts": act("const x: string = String(1);\n  return await import(x);") }))).toEqual(["manual a.ts:4"]);
    const plain = convert({ "convex/a.ts": act('return await import("../lib/p");'), "lib/p.ts": "export const p = 1;\n" });
    expect([outside(plain), copies(plain)]).toEqual([[], []]);
    const known = convert({ "convex/a.ts": act('return await import("../lib/a");'), "convex/b.ts": LIST("../lib/a"), "lib/a.ts": helper });
    expect(outside(known)).toEqual([]);
    expect(known.outputs["a.ts"]).toContain('import("./_server/lib/a")');
  });

  it("a helper of a copy that does I/O and reads the database is the original's item, like one of the folder's", () => {
    const r = convert({ "convex/a.ts": LIST("../lib/a"), "lib/a.ts": helper.replace("  return", '  await fetch("https://example.com");\n  return') });
    expect(rest(r)).toEqual(["manual mixed-io ../lib/a.ts:2", "manual async-handler a.ts:4"]);
    expect(of(r, "async-handler")[0]!.message).toContain("../lib/a.ts:2");
    expect(r.roots.roots.map((x) => x.file)).toEqual(["../lib/a.ts"]);
    expect(r.report).not.toMatch(/_server\/lib\/a\.ts:\d/);
  });
});

describe("where the output goes", () => {
  const files = { "convex/a.ts": `${LIST("../lib/a")}export { p } from "../lib/plain";\n`, "convex/lib/keep.ts": 'export { p } from "../../lib/plain";\n', "lib/a.ts": `${HELPER("../convex/_generated/server")}export { p } from "./plain";\n`, "lib/plain.ts": "export const p = 1;\n" };

  it("--in-place: the copies go in the folder, and nothing outside it changes", () => {
    const dir = write(files);
    const r = migrateConvex({ src: join(dir, "convex"), inPlace: true });
    expect(r.written.map((f) => f.slice(dir.length + 1)).sort()).toEqual(["convex/_server/lib/a.ts", "convex/a.ts", "convex/ember.config.ts", "convex/schema.ts"]);
    expect(readFileSync(join(dir, "convex/a.ts"), "utf8")).toContain('from "./_server/lib/a"');
    expect(readFileSync(join(dir, "convex/_server/lib/a.ts"), "utf8")).toContain('export { p } from "../../../lib/plain";');
    expect(readFileSync(join(dir, "lib/a.ts"), "utf8")).toBe(files["lib/a.ts"]);
    // Run again on its output, it changes nothing.
    const again = migrateConvex({ src: join(dir, "convex"), inPlace: true });
    expect([again.written, copies(again)]).toEqual([[], []]);
  });

  it("--out that is not next to the folder: every relative import that leaves it follows", () => {
    const dir = write(files);
    const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "apps/api/ember") });
    expect(r.outputs["a.ts"]).toContain('export { p } from "../../../lib/plain";');
    expect(r.outputs["a.ts"]).toContain('from "./_server/lib/a"');
    expect(r.outputs["_server/lib/a.ts"]).toContain('export { p } from "../../../../../lib/plain";');
    expect(readFileSync(join(dir, "apps/api/ember/lib/keep.ts"), "utf8")).toBe('export { p } from "../../../../lib/plain";\n');
  });
});

describe("routes on a path Ember serves itself", () => {
  const HTTP = 'import { httpRouter } from "convex/server";\nimport { httpAction } from "./_generated/server";\n';
  const own = (path: string, more = "") => `http.route({ ${path}, method: "GET", handler: httpAction(async () => new Response("mine")) });${more}\n`;
  const router = (body: string) => `${HTTP}const http = httpRouter();\n${body}export default http;\n`;
  const AUTHED = {
    "convex/convex.config.ts": CONFIG,
    "convex/auth.ts": 'import { createClient, type GenericCtx } from "@convex-dev/better-auth";\nimport { betterAuth } from "better-auth";\nimport { components } from "./_generated/api";\nimport type { DataModel } from "./_generated/dataModel";\nexport const authComponent = createClient<DataModel>(components.betterAuth);\nexport const createAuth = (ctx: GenericCtx<DataModel>) => betterAuth({ database: authComponent.adapter(ctx), emailAndPassword: { enabled: true } });\n',
  };
  const authed = (body: string) => convert({ ...AUTHED, "convex/http.ts": router(body).replace("\nconst http", '\nimport { createAuth } from "./auth";\nconst http') });

  it("an endpoint of the app is a manual item and is commented out; the other routes stay, and codegen passes", async () => {
    const dir = write({ "convex/http.ts": router(`${own('path: "/health"')}${own('path: "/hello"')}const PREFIX = "/api/auth/";\n${own("pathPrefix: PREFIX", " // last")}`) });
    const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
    expect(rest(r)).toEqual(["manual reserved-route http.ts:4", "manual reserved-route http.ts:7"]);
    expect(of(r, "reserved-route")[0]!.message).toMatch(/^`GET \/health`: Ember's Worker serves `\/health` itself/);
    expect(of(r, "reserved-route")[1]!.message).toMatch(/hands every request under `\/api\/auth\/` to Better Auth/);
    const text = r.outputs["http.ts"]!;
    expect(text).toMatch(/^\/\/ TODO\(ember\): GET \/health was left out.*\n\/\/ http\.route\(\{ path: "\/health"/m);
    expect(text).toMatch(/^http\.route\(\{ path: "\/hello"/m);
    expect(await verify(join(dir, "ember"), false)).toEqual({ codegenWarnings: [], diagnostics: [] });
  }, 60_000);

  it.each(["/ws", "/api/query", "/api/storage/x", "/api/_ember/y", "/health/deep", "/api/auth"])("%s is reserved", (path) => {
    expect(rest(convert({ "convex/http.ts": router(own(`path: "${path}"`)) }))).toEqual(["manual reserved-route http.ts:4"]);
  });
  it.each(["/healthz", "/api/authors", "/api/queryx", "/"])("negative: %s is not", (path) => {
    const r = convert({ "convex/http.ts": router(own(path === "/" ? 'pathPrefix: "/"' : `path: "${path}"`)) });
    expect(rest(r)).toEqual([]);
    expect(r.outputs["http.ts"]).not.toContain("TODO");
  });
  it("negative: another object's `route`; a path that is not known here stays, and codegen refuses it if it has to", () => {
    const body = 'declare const app: { route(o: { path: string }): void };\napp.route({ path: "/health" });\ndeclare const at: string;\nhttp.route({ path: at, method: "GET", handler: httpAction(async () => new Response("x")) });\n';
    const r = convert({ "convex/http.ts": router(body) });
    expect(rest(r)).toEqual([]);
    expect(r.outputs["http.ts"]).toContain(body);
  });

  it.each([
    ["inline", ["GET", "POST"].map((m) => `http.route({ pathPrefix: "/api/auth/", method: "${m}", handler: httpAction(async (ctx, request) => createAuth(ctx).handler(request)) });\n`).join("")],
    ["held by a constant, for two methods", 'const handler = httpAction(async (ctx, request) => {\n  const auth = createAuth(ctx);\n  const response = await auth.handler(request);\n  return response;\n});\nhttp.route({ pathPrefix: "/api/auth/", method: "GET", handler });\nhttp.route({ pathPrefix: "/api/auth/", method: "POST", handler: handler });\n'],
    ["in a loop", 'for (const method of ["GET", "POST"] as const) http.route({ pathPrefix: "/api/auth/", method, handler: httpAction(async (ctx, request) => createAuth(ctx).handler(request)) });\n'],
    ["in a forEach", '["GET", "POST"].forEach((method) => http.route({ pathPrefix: "/api/auth/", method, handler: httpAction(async (ctx, request) => createAuth(ctx).handler(request)) }));\n'],
    ["in a forEach with a block", '(["GET", "POST"] as const).forEach(function (method) {\n  http.route({ pathPrefix: "/api/auth/", method, handler: httpAction(async (ctx, request) => createAuth(ctx).handler(request)) });\n});\n'],
  ])("Better Auth's own handler goes, as registerRoutes does: %s", (_, body) => {
    const r = authed(body);
    expect(rest(r)).toEqual([]);
    expect(of(r, "auth-routes").length).toBeGreaterThan(0);
    expect(r.outputs["http.ts"]).not.toMatch(/createAuth|handler|TODO|notConverted/);
  });
  it.each([
    ["more than the handler", "async (ctx, request) => { console.log(request.url); return createAuth(ctx).handler(request); }"],
    ["a step whose answer nothing uses", "async (ctx, request) => { const seen = request.headers.get('x'); const auth = createAuth(ctx); return auth.handler(request); }"],
    ["another request", "async (ctx, request) => createAuth(ctx).handler(new Request(request.url))"],
    ["its response changed", "async (ctx, request) => new Response((await createAuth(ctx).handler(request)).body)"],
  ])("negative: an endpoint that does %s is the app's own", (_, handler) => {
    const r = authed(`http.route({ pathPrefix: "/api/auth/", method: "POST", handler: httpAction(${handler}) });\n`);
    expect(rest(r)).toEqual(["manual reserved-route http.ts:5"]);
    expect(r.outputs["http.ts"]).toContain("// http.route(");
  });
  it("a route that is not a statement of its own leaves code that still runs", () => {
    const r = convert({ "convex/http.ts": router('(["GET", "POST"] as const).forEach((method) => http.route({ path: "/health", method, handler: httpAction(async () => new Response("x")) }));\nif (process.env.X) http.route({ path: "/health", method: "PUT", handler: httpAction(async () => new Response("x")) });\n') });
    expect(rest(r)).toEqual(["manual reserved-route http.ts:4", "manual reserved-route http.ts:5"]);
    expect(r.outputs["http.ts"]).toMatch(/forEach\(\(method\) => undefined\);\nif \(process\.env\.X\) \{\n\/\/ TODO\(ember\): PUT \/health was left out: [^\n]*\n\/\/ http\.route\(\{ path: "\/health", method: "PUT",[^\n]*\n\}\n/);
  });
});
