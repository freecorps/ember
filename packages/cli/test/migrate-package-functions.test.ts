// `ember migrate convex`: a Convex function that a package has ready, and that the app only exports again (#617).
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex } from "../src/migrate/index.ts";
import { convexGenerated } from "./convex-oracle.ts";
import { TMP } from "./helpers.ts";

const JS = `import { httpActionGeneric, queryGeneric } from "convex/server";
import { v } from "convex/values";
const collect = async (ctx) => await ctx.db.query("books").collect();
export const listBooks = queryGeneric({ args: {}, handler: collect });
export const staffQuery = queryGeneric;
export const makeList = (query) => query({ args: {}, handler: collect });
export const listOf = () => ({ list: listBooks });
export const hook = httpActionGeneric(async () => new Response(""));
export const LIMIT = 3;
export const bookArgs = { id: v.string() };
export const labelOf = (s) => s;
export default listBooks;
`;
const TYPES = `import type { GenericDataModel, PublicHttpAction, QueryBuilder, RegisteredQuery } from "convex/server";
import type { VString } from "convex/values";
type List = RegisteredQuery<"public", {}, Promise<unknown[]>>;
export declare const listBooks: List;
export declare const staffQuery: QueryBuilder<GenericDataModel, "public">;
export declare const makeList: (query: unknown) => List;
export declare const listOf: () => { list: List };
export declare const hook: PublicHttpAction;
export declare const LIMIT: number;
export declare const bookArgs: { id: VString<string> };
export declare const labelOf: (s: string) => string;
export interface Book { id: string; isHttp: boolean }
export default listBooks;
`;
const FILES: Record<string, string> = {
  "convex/schema.ts": `import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ books: defineTable({ name: v.string() }) });\n`,
  "node_modules/ready/package.json": `{ "name": "ready", "version": "0.0.0", "type": "module", "main": "index.js", "types": "index.d.ts" }`,
  "node_modules/ready/index.js": JS,
  "node_modules/ready/index.d.ts": TYPES,
  "node_modules/plain/package.json": `{ "name": "plain", "version": "0.0.0", "type": "module", "main": "index.js" }`,
  "node_modules/plain/index.js": JS,
  "node_modules/loose/package.json": `{ "name": "loose", "version": "0.0.0", "type": "module", "main": "index.js", "types": "index.d.ts" }`,
  "node_modules/loose/index.js": JS,
  "node_modules/loose/index.d.ts": "export declare const listBooks: any;\nexport declare const LIMIT: number;\nexport type Book = any;\n",
  // (A package of the same repository, by its source.)
  "node_modules/@desk/shared/package.json": `{ "name": "@desk/shared", "version": "0.0.0", "type": "module", "main": "./src/index.ts" }`,
  "node_modules/@desk/shared/src/index.ts": `import { queryGeneric } from "convex/server";\nexport const listBooks = queryGeneric({ args: {}, handler: async (ctx) => await ctx.db.query("books").collect() });\nexport const staffQuery = queryGeneric;\nexport const LIMIT = 3;\n`,
};
const DEF = `{ args: {}, handler: async (ctx) => await ctx.db.query("books").collect() }`;

let made = 0;
const convert = (files: Record<string, string>) => {
  const dir = join(TMP, `package-functions-${process.pid}-${made++}`);
  for (const [f, text] of Object.entries({ ...FILES, ...Object.fromEntries(Object.entries(files).map(([f, text]) => [`convex/${f}`, `${text}\n`])) })) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  convexGenerated(dir);
  try {
    return migrateConvex({ src: join(dir, "convex"), dryRun: true }).findings;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const items = (files: Record<string, string>): string[] =>
  convert(files)
    .filter((f) => f.code === "package-function")
    .map((f) => {
      expect(f.severity).toBe("manual");
      return `${f.file}:${f.line} ${f.message.slice(0, f.message.search(/[.,] /))}`;
    });

describe("migrate convex: a Convex function that a package made (#617)", () => {
  it.each<[string, Record<string, string>, string[]]>([
    ["exported again", { "b.ts": `export { listBooks } from "ready";` }, ["b.ts:1 `listBooks` is a Convex function of `ready`"]],
    ["by another name, beside what is none", { "b.ts": `export {\n  LIMIT, bookArgs, labelOf, type Book,\n  listBooks as list,\n} from "ready";` }, ["b.ts:3 `listBooks` is a Convex function of `ready`"]],
    ["with all that the package has", { "b.ts": `export * from "ready";` }, ["b.ts:1 `listBooks` is a Convex function of `ready`", "b.ts:1 `hook` is a Convex function of `ready`"]],
    ["imported, and in a constant", { "b.ts": `import { listBooks } from "ready";\nexport const list = listBooks;` }, ["b.ts:2 `list` is a Convex function of `ready`"]],
    ["in a constant that is exported below", { "b.ts": `import { listBooks } from "ready";\nconst list = listBooks;\nexport { list as all };` }, ["b.ts:3 `list` is a Convex function of `ready`"]],
    ["imported, and exported below", { "b.ts": `import { listBooks } from "ready";\nexport { listBooks };` }, ["b.ts:2 `listBooks` is a Convex function of `ready`"]],
    ["a member of the module", { "b.ts": `import * as R from "ready";\nexport const list = R.listBooks;` }, ["b.ts:2 `list` is a Convex function of `ready`"]],
    ["the default export", { "b.ts": `import list from "ready";\nexport default list;` }, ["b.ts:2 `list` is a Convex function of `ready`"]],
    ["taken out of what a call gives", { "b.ts": `import { listOf } from "ready";\nexport const { list } = listOf();` }, ["b.ts:2 `list` is a Convex function made with `ready`"]],
    ["made with a builder of the package", { "b.ts": `import { staffQuery } from "ready";\nexport const list = staffQuery(${DEF});` }, ["b.ts:2 `list` is a Convex function made with `ready`"]],
    ["made with that, through a module of the app", { "lib.ts": `export { staffQuery } from "ready";`, "b.ts": `import { staffQuery } from "./lib";\nexport const list = staffQuery(${DEF});` }, ["b.ts:2 `list` is a Convex function made with `ready`"]],
    ["made by a function of the app, with that", { "b.ts": `import { staffQuery } from "ready";\nconst own = () => staffQuery(${DEF});\nexport const list = own();` }, ["b.ts:3 `list` is a Convex function made with `ready`"]],
    ["exported by two modules of the app: said where the package is named", { "lib.ts": `export { listBooks } from "ready";`, "b.ts": `export { listBooks as list } from "./lib";` }, ["lib.ts:1 `listBooks` is a Convex function of `ready`"]],
    ["a handler of a route", { "http.ts": `import { httpRouter } from "convex/server";\nimport { hook } from "ready";\nconst http = httpRouter();\nhttp.route({ path: "/hook", method: "POST", handler: hook });\nexport default http;` }, ["http.ts:4 `hook` is a Convex function of `ready`"]],
    ["of a package of the same repository", { "b.ts": `export { listBooks, LIMIT } from "@desk/shared";` }, ["b.ts:1 `listBooks` is a Convex function of `@desk/shared`"]],
    ["made with a builder of that", { "b.ts": `import { staffQuery } from "@desk/shared";\nexport const list = staffQuery(${DEF});` }, ["b.ts:2 `list` is a Convex function made with `@desk/shared`"]],
    ["a package without types: it may be one", { "b.ts": `import { listBooks } from "plain";\nexport const list = listBooks;` }, ["b.ts:2 `list` comes from `plain`"]],
    ["one whose type says nothing, with all that the package has", { "b.ts": `export * from "loose";` }, ["b.ts:1 `listBooks` comes from `loose`"]],
    ["all of a package without types", { "b.ts": `export * from "plain";` }, ['b.ts:1 `export * from "plain";` comes from `plain`']],
  ])("%s", (_, files, wanted) => {
    expect(items(files)).toEqual(wanted);
  });

  it.each<[string, Record<string, string>]>([
    ["a constant, validators, a function, a type", { "b.ts": `import { bookArgs, LIMIT } from "ready";\nimport { query } from "./_generated/server";\nexport { labelOf, LIMIT, bookArgs } from "ready";\nexport type { Book } from "ready";\nexport const most = LIMIT;\nexport const one = query({ args: bookArgs, handler: async (_ctx, { id }) => id });` }],
    ["functions of the app, also through a module of it", { "lib.ts": `import { query } from "./_generated/server";\nexport const list = query(${DEF});`, "b.ts": `import { list as all } from "./lib";\nexport { list } from "./lib";\nexport const again = all;` }],
    ["what has rules of its own", { "b.ts": `import { crud } from "convex-helpers/server/crud";\nimport schema from "./schema";\nexport const { create } = crud(schema, "books");` }],
    ["what a call of a package without types gives", { "b.ts": `import { labelOf } from "plain";\nexport const label = labelOf("a");` }],
    ["one that is only imported", { "b.ts": `import { listBooks } from "ready";\nexport const n = typeof listBooks;` }],
  ])("no item: %s", (_, files) => {
    expect(items(files)).toEqual([]);
  });

  it("a builder of the app that is made from a thousand others is not too deep for TypeScript", () => {
    const N = 1200;
    // (From the last to the first, so that the type of each asks for all those under it.)
    const many = Array.from({ length: N }, (_, i) => `const m${N - i} = customAction(${i === N - 1 ? "action" : `m${N - i - 1}`}, customCtx(async () => ({ k: 1 })));\n`).join("");
    const f = `m${N}({ args: {}, handler: async () => 1 } as any)`;
    expect(items({ "b.ts": `import { customCtx, customAction } from "convex-helpers/server/customFunctions";\nimport { action } from "./_generated/server";\n${many}export const one = ${f};\nconst two = ${f};\nexport { two };` })).toEqual([]);
  });

  it("one item where the package is given a builder of the app", () => {
    const all = convert({ "b.ts": `import { makeList } from "ready";\nimport { query } from "./_generated/server";\nexport const list = makeList(query);` });
    expect(all.filter((f) => f.severity === "manual").map((f) => f.code)).toEqual(["unread-handler"]);
  });
});
