// @vitest-environment node
// What the package costs over the packages it wraps (#241): gzip, minified, over the same app written with Ember's names.
// The hooks and the auth components together stay under 1 KiB. Convex's client class, its HTTP client, the optimistic
// helpers and the React Query entry have ceilings of their own, a little over what they were measured at: raising one is
// a decision. (`ConvexReactClient` does not fit the 1 KiB: README, "Size".)
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import * as esbuild from "esbuild";
import { expect, test } from "vitest";

async function bundle(contents: string) {
  const r = await esbuild.build({
    stdin: { contents, resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "ts" },
    bundle: true,
    write: false,
    minify: true,
    outdir: "out",
    format: "esm",
    platform: "browser",
    conditions: ["@freecorps/ember-source"],
    external: ["react", "@tanstack/react-query"],
    metafile: true,
    logLevel: "silent",
  });
  const files = Object.values(r.metafile.outputs).flatMap((o) => Object.entries(o.inputs).flatMap(([f, i]) => (i.bytesInOutput ? [f.startsWith("../") ? f.slice(3) : `convex-compat/${f}`] : [])));
  return { size: gzipSync(r.outputFiles[0]!.contents, { level: 9 }).length, files };
}
/** An app that uses `names` of each module. */
const app = (uses: Record<string, string>) =>
  Object.entries(uses)
    .map(([from, names], i) => `import { ${names} } from "${from}"; globalThis.x${i} = [${names}];`)
    .join("\n");
const over = async (ours: string, theirs: string) => (await bundle(ours)).size - (await bundle(theirs)).size;

const HOOKS = "useQuery, useMutation, useAction, usePaginatedQuery, useQueries";
const AUTH = "ConvexProviderWithAuth, useConvexAuth, Authenticated, Unauthenticated, AuthLoading, AuthRefreshing";
const client = app({ "@freecorps/ember-client": "EmberClient, watchAuth", "@freecorps/ember-react": "EmberProvider, useEmberClient" });
const hooks = app({ "@freecorps/ember-client": "EmberClient, watchAuth", "@freecorps/ember-react": `EmberProvider, useEmberClient, ${HOOKS}` });
const CLASS = "ConvexReactClient, ConvexProvider, useConvex";
const whole = `${CLASS}, ${HOOKS}`;

test("the client class with its provider", async () => {
  expect(await over(app({ "./src/react.ts": CLASS }), client)).toBeLessThan(3_276);
});

test("the hooks and the auth components: under 1 KiB", async () => {
  const both = await over(app({ "./src/react.ts": `${whole}, ${AUTH}` }), hooks);
  expect(both - (await over(app({ "./src/react.ts": CLASS }), client))).toBeLessThan(1024);
});

test("the optimistic helpers for paginated lists", async () => {
  expect(await over(app({ "./src/react.ts": `${whole}, insertAtTop, insertAtPosition, insertAtBottomIfLoaded, optimisticallyUpdateValueInPaginatedQuery` }), app({ "./src/react.ts": whole }))).toBeLessThan(1_150);
});

test("/browser", async () => {
  expect(await over(app({ "./src/browser.ts": "ConvexHttpClient" }), app({ "@freecorps/ember-client": "EmberClient, mutateOverHttp" }))).toBeLessThan(1_350);
});

test("/react-query, over the hooks and Ember's own React Query package", async () => {
  const names = "ConvexQueryClient, convexQuery, convexAction";
  const wrapped = { "./src/react.ts": whole, "@freecorps/ember-react-query": "EmberQueryClient, emberQuery, emberQueryOneShot" };
  expect(await over(app({ "./src/react.ts": whole, "./src/react-query.ts": names }), app({ ...wrapped, "./src/browser.ts": "ConvexHttpClient" }))).toBeLessThan(850);
  // With the HTTP client that a server render goes through.
  expect(await over(app({ "./src/react.ts": whole, "./src/react-query.ts": names }), app(wrapped))).toBeLessThan(2_000);
});

test("/values and /server", async () => {
  expect(await over(app({ "./src/values.ts": "v, ConvexError" }), app({ "@freecorps/ember-values": "v", "@freecorps/ember-client": "isAppError" }))).toBeLessThan(200);
  // References and types: no client comes with them.
  expect((await bundle(app({ "./src/server.ts": "anyApi, getFunctionName, makeFunctionReference" }))).files.filter((f) => /^(client\/src\/client|react)/.test(f))).toEqual([]);
});

test("what an app does not import is not in its bundle", async () => {
  const { files } = await bundle(app({ "./src/react.ts": whole }));
  expect(files).toContain("convex-compat/src/hooks.ts");
  expect(files.filter((f) => /convex-compat\/src\/(auth|optimistic|http-client|react-query|values)\.ts$|client\/src\/http-mutation|^react-query/.test(f))).toEqual([]);
});

test("/better-auth/react, over the provider of @freecorps/ember-auth and the client; no Better Auth and no server code with it", async () => {
  const under = `${CLASS}, useQuery, ${AUTH}`;
  const provider = app({ "./src/react.ts": under, "./src/better-auth/react.ts": "ConvexBetterAuthProvider, AuthBoundary" });
  // (1,240 bytes before gzip. After it, 430 to 475: that moves with the code beside it, the client's and the hook's.)
  expect(await over(provider, app({ "./src/react.ts": under, "@freecorps/ember-auth/react": "useBetterAuthToken" }))).toBeLessThan(480);
  const { files } = await bundle(provider);
  expect(files.filter((f) => /^auth\/|better-auth/.test(f)).sort()).toEqual(["auth/src/react.ts", "convex-compat/src/better-auth/react.ts"]);
  // A plugin of a few lines.
  expect((await bundle(app({ "./src/better-auth/client/plugins.ts": "convexClient" }))).size).toBeLessThan(180);
});
