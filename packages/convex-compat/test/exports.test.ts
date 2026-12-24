// @vitest-environment node
// Every name of Convex's client entries, types included, is here or in the README's list of those that are not: a new
// release of `convex` with another name fails until someone decides.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, test } from "vitest";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const readme = readFileSync(file("../README.md"), "utf8");
const missing = readme.slice(readme.indexOf("## Not provided"), readme.indexOf("## Size"));

/** `convex/server` is mostly a backend's. */
const CLIENT_SIDE = ["anyApi", "getFunctionName", "makeFunctionReference"];
const CLIENT_TYPES = ["AnyApi", "ArgsAndOptions", "FunctionArgs", "FunctionReference", "FunctionReturnType", "FunctionType", "FunctionVisibility", "OptionalRestArgs", "PaginationOptions", "PaginationResult"];

const ENTRIES = ["react", "browser", "server", "values"] as const;
const theirs = (entry: string) => file(`../node_modules/convex/dist/esm-types/${entry}/index.d.ts`);
const ours = (entry: string) => file(`../src/${entry}.ts`);
const listed = (name: string) => missing.includes(`\`${name}\``);

describe("at run time", () => {
  test.each(ENTRIES)("convex/%s", async (entry) => {
    const [their, our] = [await import(`convex/${entry}`), await import(`../src/${entry}.ts`)].map((m) => Object.keys(m as object).filter((k) => k !== "default"));
    const wanted = entry === "server" ? CLIENT_SIDE : their!;
    expect(their).toEqual(expect.arrayContaining(wanted));
    expect(wanted.filter((name) => !our!.includes(name) && !listed(name))).toEqual([]);
    // And nothing under a name of Convex's own that Convex does not have.
    expect(our!.filter((name) => !their!.includes(name))).toEqual([]);
  });
});

describe("types", () => {
  const program = ts.createProgram([...ENTRIES, "react-query"].flatMap((e) => (e === "react-query" ? [ours(e)] : [ours(e), theirs(e)])), {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    customConditions: ["@freecorps/ember-source"],
    allowImportingTsExtensions: true,
    noEmit: true,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const names = (path: string) => checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(path)!)!).map((s) => s.name);

  test.each(ENTRIES)("convex/%s", (entry) => {
    const [their, our] = [names(theirs(entry)), names(ours(entry))];
    const wanted = entry === "server" ? [...CLIENT_SIDE, ...CLIENT_TYPES] : their;
    expect(their.length).toBeGreaterThan(5);
    expect(their).toEqual(expect.arrayContaining(wanted));
    expect(wanted.filter((name) => !our.includes(name) && !listed(name))).toEqual([]);
    // (`ConnectionState` is what `useConvexConnectionState` gives. Convex has the name in `convex/browser` only.)
    expect(our.filter((name) => !their.includes(name))).toEqual(entry === "react" ? ["ConnectionState"] : []);
  });
});

test("the README lists nothing that is here", async () => {
  const all = (await Promise.all(ENTRIES.map((e) => import(`../src/${e}.ts`)))).flatMap((m) => Object.keys(m as object));
  expect(all.filter((name) => listed(name) && !["ConvexProviderWithAuth"].includes(name))).toEqual([]);
});

test("@convex-dev/react-query 0.1.0", async () => {
  const names = ["ConvexQueryClient", "convexAction", "convexQuery", "optimisticallyUpdateValueInPaginatedQuery", "useConvex", "useConvexAction", "useConvexAuth", "useConvexMutation", "useConvexPaginatedQuery", "useConvexQueries", "useConvexQuery"];
  expect(Object.keys(await import("../src/react-query.ts")).sort()).toEqual(names);
});

test("the version the README names is the one these tests ran against", () => {
  const { version } = JSON.parse(readFileSync(file("../node_modules/convex/package.json"), "utf8")) as { version: string };
  expect(readme).toContain(`convex\` ${version}`);
});

/** What `@convex-dev/better-auth` gives a client under three of its entries, types included. */
describe("@convex-dev/better-auth", () => {
  const BETTER_AUTH = ["react-start", "react", "client/plugins"] as const;
  const [their, our] = [(e: string) => file(`../node_modules/@convex-dev/better-auth/dist/${e}/index.d.ts`), (e: string) => ours(`better-auth/${e}`)];
  const program = ts.createProgram(BETTER_AUTH.flatMap((e) => [their(e), our(e)]), { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, customConditions: ["@freecorps/ember-source"], allowImportingTsExtensions: true, noEmit: true, skipLibCheck: true });
  const checker = program.getTypeChecker();
  const names = (path: string) => checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(path)!)!).map((s) => s.name);

  test.each(BETTER_AUTH)("%s", (entry) => {
    const [all, mine] = [names(their(entry)), names(our(entry))];
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.filter((n) => !all.includes(n))).toEqual([]);
    expect(all.filter((n) => !mine.includes(n) && !listed(n))).toEqual([]);
  });

  test("the version the README names is the one these tests ran against", () => {
    const { version } = JSON.parse(readFileSync(file("../node_modules/@convex-dev/better-auth/package.json"), "utf8")) as { version: string };
    expect(readme).toContain(`@convex-dev/better-auth\` ${version}`);
  });
});
