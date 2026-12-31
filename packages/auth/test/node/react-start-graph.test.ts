/** What the web app's side of Ember's auth brings with it: no Better Auth and no Worker code, and nothing in the others. */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, test } from "vitest";

const inputs = async (entry: string) => {
  const { metafile } = await build({ entryPoints: [join(dirname(fileURLToPath(import.meta.url)), `../../src/${entry}.ts`)], bundle: true, write: false, metafile: true, format: "esm", packages: "external", external: ["cloudflare:*"], logLevel: "silent" });
  const out = Object.values(metafile.outputs)[0]!;
  return { files: Object.keys(out.inputs).map((f) => f.replace(/^.*src\//, "")).sort(), imports: out.imports.map((i) => i.path).sort() };
};

test("react-start and react are small and on their own", async () => {
  expect(await inputs("react-start")).toEqual({ files: ["react-start.ts", "types.ts"], imports: ["@tanstack/react-start/server"] });
  expect(await inputs("react")).toEqual({ files: ["react.ts"], imports: ["@freecorps/ember-values/retry-after", "@freecorps/ember-values/token-end", "react"] });
  // (The modules that say when a token ends and how long a 429 asks to wait, for the client too: they bring nothing else.)
  for (const file of ["token-end", "retry-after"]) expect(await inputs(`../../values/src/${file}`)).toEqual({ files: [`${file}.ts`], imports: [] });
  for (const entry of ["index", "worker", "lazy", "remote"]) expect((await inputs(entry)).files.filter((f) => /^react/.test(f))).toEqual([]);
});
