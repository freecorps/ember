// The lists of `ember migrate convex-client` against the packages: every name on them is in Ember's package, and every
// name that a client's entry of Convex has is on them or gives an item.
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import { BACKEND, COMPAT, HOLDS, LEFT, MODULES, NATIVE } from "../src/migrate-client/names.ts";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const OURS: Record<string, string> = Object.fromEntries(Object.entries(MODULES).map(([m, { to }]) => [m, to]));
const THEIRS: Record<string, string> = {
  "convex/react": at("../node_modules/convex/dist/esm-types/react/index.d.ts"),
  "convex/browser": at("../node_modules/convex/dist/esm-types/browser/index.d.ts"),
  "convex/server": at("../node_modules/convex/dist/esm-types/server/index.d.ts"),
  "convex/values": at("../node_modules/convex/dist/esm-types/values/index.d.ts"),
  ...Object.fromEntries(["react", "react-start", "client/plugins"].map((e) => [`@convex-dev/better-auth/${e}`, at(`../../convex-compat/node_modules/@convex-dev/better-auth/dist/${e}/index.d.ts`)])),
};
const options: ts.CompilerOptions = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, customConditions: ["@freecorps/ember-source"], allowImportingTsExtensions: true, noEmit: true, skipLibCheck: true };
const file = (specifier: string) => {
  const hit = ts.resolveModuleName(specifier, at("./x.ts"), options, ts.sys).resolvedModule;
  if (!hit) throw new Error(`${specifier} is not installed`);
  return hit.resolvedFileName;
};
const files = new Map<string, string>([...Object.entries(OURS).map(([m, to]) => [`ours ${m}`, file(to)] as const), ...Object.entries(THEIRS).map(([m, f]) => [`theirs ${m}`, f] as const), ["theirs @convex-dev/react-query", file("@convex-dev/react-query")] as const]);
for (const [m, { to }] of Object.entries(NATIVE)) files.set(`native ${m}`, file(to));
const program = ts.createProgram([...files.values()], options);
const checker = program.getTypeChecker();
const names = (key: string) => checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(files.get(key)!)!)!).map((s) => s.name);

/** Convex's names that Ember's packages do not have: each gives an item. One that is new here has to be looked at. */
const ITEMS: Record<string, string[]> = {
  "convex/react": ["UsePaginatedQueryObjectReturnType", "UsePaginatedQueryOptions", "WatchQueryOptions", "resetPaginationId", "usePaginatedQuery_experimental"],
  "convex/browser": ["BaseConvexClient", "BaseConvexClientOptions", "ConvexClient", "ConvexClientOptions", "FunctionResult", "QueryJournal", "QueryToken", "SubscribeOptions"],
  "convex/values": ["AsObjectValidator", "Base64", "CommitTsPlaceholder", "ObjectFieldType", "RecordKeyValidatorJSON", "RecordValueValidatorJSON", "VCommitTs", "VFunction", "ValidatorJSON", "asObjectValidator", "convexToJson", "getConvexSize", "getDocumentSize", "jsonToConvex"],
  "@convex-dev/react-query": [],
  "@convex-dev/better-auth/react": ["AuthClientWithCrossDomain"],
  "@convex-dev/better-auth/react-start": [],
  "@convex-dev/better-auth/client/plugins": ["crossDomainClient", "getCookie", "getSetCookie"],
};

describe.each(Object.keys(MODULES))("%s", (module) => {
  test("every name on the list is one of Ember's", () => {
    expect([...MODULES[module]!.names].filter((n) => !names(`ours ${module}`).includes(n))).toEqual([]);
  });
  if (ITEMS[module])
    test("every other name of Convex's is known to give an item", () => {
      expect(names(`theirs ${module}`).filter((n) => !MODULES[module]!.names.has(n)).sort()).toEqual(ITEMS[module]);
    });
});

test("what makes a file a backend's is in `convex/server`, and in no client's list", () => {
  const theirs = names("theirs convex/server");
  expect([...BACKEND].filter((n) => !theirs.includes(n) || MODULES["convex/server"]!.names.has(n))).toEqual([]);
});

test("each entry of `convex` moves, or stays with a reason", async () => {
  const { exports } = (await import("convex/package.json", { with: { type: "json" } })).default as { exports: Record<string, unknown> };
  const entries = Object.keys(exports).flatMap((e) => (e === "." || e === "./package.json" ? [] : [`convex/${e.slice(2)}`]));
  expect(entries.length).toBeGreaterThan(5);
  expect(entries.filter((e) => !MODULES[e] && !LEFT.some(([re]) => re.test(e)))).toEqual([]);
});

describe("--native", () => {
  const compat = Object.entries(MODULES).filter(([, { to }]) => to.startsWith(COMPAT));

  test.each(Object.keys(NATIVE))("what moves from %s is on the compat package's list, and in Ember's own package", (module) => {
    const { names: moves } = NATIVE[module]!;
    expect([...moves].filter((n) => !MODULES[module]!.names.has(n) || !names(`native ${module}`).includes(n))).toEqual([]);
  });

  test("every other name stays for one reason, and each reason is of names that stay", () => {
    const stays = compat.flatMap(([m, { names: all }]) => [...all].filter((n) => !NATIVE[m]?.names.has(n)));
    const said = HOLDS.flatMap(([all]) => [...all]);
    expect([...new Set(stays)].sort()).toEqual([...said].sort());
  });
});
