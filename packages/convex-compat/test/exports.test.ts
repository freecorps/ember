// @vitest-environment node
// Every name that Convex's entries give a client at run time is here, or in the README's list of those that are not:
// a new release of `convex` with another name fails until someone decides.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const missing = readme.slice(readme.indexOf("## Not provided"));

/** `convex/server` is mostly a backend's. */
const CLIENT_SIDE = ["anyApi", "getFunctionName", "makeFunctionReference"];

test.each(["react", "browser", "server", "values"])("convex/%s", async (entry) => {
  const [theirs, ours] = [await import(`convex/${entry}`), await import(`../src/${entry}.ts`)].map((m) => Object.keys(m as object).filter((k) => k !== "default"));
  const wanted = entry === "server" ? CLIENT_SIDE : theirs!;
  expect(theirs).toEqual(expect.arrayContaining(wanted));
  expect(wanted.filter((name) => !ours!.includes(name) && !missing.includes(`\`${name}\``))).toEqual([]);
  // And nothing under a name of Convex's own that Convex does not have.
  expect(ours!.filter((name) => !theirs!.includes(name))).toEqual([]);
});

test("@convex-dev/react-query 0.1.0", async () => {
  const names = ["ConvexQueryClient", "convexAction", "convexQuery", "optimisticallyUpdateValueInPaginatedQuery", "useConvex", "useConvexAction", "useConvexAuth", "useConvexMutation", "useConvexPaginatedQuery", "useConvexQueries", "useConvexQuery"];
  expect(Object.keys(await import("../src/react-query.ts")).sort()).toEqual(names);
});

test("the version the README names is the one these tests ran against", () => {
  const { version } = JSON.parse(readFileSync(new URL("../node_modules/convex/package.json", import.meta.url), "utf8")) as { version: string };
  expect(readme).toContain(`convex\` ${version}`);
});
