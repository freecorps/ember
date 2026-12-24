// @vitest-environment node
// What an app ships for what it does not import (#241): nothing. The same check as `packages/client/bench/bundle-size.ts`
// makes by size, by the code that lands in the bundle.
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { expect, test } from "vitest";

/** An app's bundle: its text, and the files that have code in it. */
async function bundle(contents: string) {
  const r = await esbuild.build({
    stdin: { contents, resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "ts" },
    bundle: true,
    write: false,
    outdir: "out",
    format: "esm",
    conditions: ["@freecorps/ember-source"],
    external: ["react"],
    metafile: true,
    logLevel: "silent",
  });
  const files = Object.values(r.metafile.outputs).flatMap((o) => Object.entries(o.inputs).flatMap(([f, i]) => (i.bytesInOutput ? [f] : [])));
  return { text: r.outputFiles[0]!.text, files };
}

const app = `
  import { EmberClient } from "@freecorps/ember-client";
  import { EmberProvider, useMutation, usePaginatedQuery, useQuery } from "./src/index.ts";
  globalThis.app = [new EmberClient({ url: "https://x.test" }), EmberProvider, useMutation, usePaginatedQuery, useQuery];
`;
const auth = /client\/src\/auth\.ts$/;
const http = /client\/src\/http-mutation\.ts$/;

test("useQueries, watchAuth and mutateOverHttp cost nothing to an app that does not import them", async () => {
  const { text, files } = await bundle(app);
  expect(text).toMatch(/function usePaginatedQuery\b/);
  expect(text).not.toMatch(/function (useQueries|watchAuth|mutateOverHttp)\b/);
  expect(files.filter((f) => auth.test(f) || http.test(f))).toEqual([]);
});

test("and each one comes alone", async () => {
  const queries = await bundle(`${app} export { useQueries } from "./src/index.ts";`);
  expect(queries.text).toMatch(/function useQueries\b/);
  expect(queries.files.filter((f) => auth.test(f) || http.test(f))).toEqual([]);
  const watch = await bundle(`${app} export { watchAuth } from "@freecorps/ember-client";`);
  expect(watch.files.filter((f) => auth.test(f) || http.test(f))).toHaveLength(1);
  expect(watch.text).not.toMatch(/function (useQueries|mutateOverHttp)\b/);
  const post = await bundle(`${app} export { mutateOverHttp } from "@freecorps/ember-client";`);
  expect(post.files.filter((f) => http.test(f))).toHaveLength(1);
  expect(post.text).not.toMatch(/function (useQueries|watchAuth)\b/);
});
