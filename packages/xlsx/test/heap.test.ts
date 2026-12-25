// The copy of a cell's text (docs/design/xlsx.md §5, "Memory") in workerd itself, whose V8 is not Node's: a batch of short
// texts, each beside 1 MB that is thrown away, in a heap that holds a few of those. Without the copy workerd dies.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";
import { changed, zip } from "./make.ts";

const HEAP_MB = 64;
const ROWS = 100;
let mf: Miniflare;
const flags = process.env.MINIFLARE_WORKERD_V8_FLAGS;

beforeAll(async () => {
  const contents = `import { read } from "./src/read.ts";
export default { async fetch(req) {
  const kept = [];
  for await (const s of read(new Uint8Array(await req.arrayBuffer()))) for await (const b of s.batches(500)) kept.push(b);
  return Response.json({ batches: kept.length, texts: kept.flat().filter((r) => [...r.cells[0]].length === 16).length });
} };`;
  const { outputFiles } = await build({ stdin: { contents, resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "ts" }, bundle: true, write: false, format: "esm", target: "es2022", external: ["node:*"], conditions: ["@freecorps/ember-source"] });
  process.env.MINIFLARE_WORKERD_V8_FLAGS = `--max-heap-size=${HEAP_MB}`;
  mf = new Miniflare(convertV4MiniflareOptions({ modules: [{ type: "ESModule", path: "worker.mjs", contents: outputFiles[0]!.text }], compatibilityDate: "2026-10-01", compatibilityFlags: ["nodejs_compat"] }));
  await mf.ready;
}, 60_000);
afterAll(async () => {
  if (flags === undefined) delete process.env.MINIFLARE_WORKERD_V8_FLAGS;
  else process.env.MINIFLARE_WORKERD_V8_FLAGS = flags;
  await mf?.dispose();
});

it.each([
  ["one byte for a character", "a"],
  ["two", "課"],
])("texts of 16 characters, %s, each beside 1 MB of padding", async (_, c) => {
  const pad = "x".repeat(1_000_000);
  const rows = Array.from({ length: ROWS }, (_, i) => `<row a="${pad}"><c r="A${i + 1}" t="str"><v>${c.repeat(16)}</v></c></row>`).join("");
  const file = zip(changed({ sheets: [rows] }, {}));
  expect(file.length).toBeLessThan(400_000);
  const res = await mf.dispatchFetch("http://xlsx/", { method: "POST", body: file });
  expect(await res.json()).toEqual({ batches: 1, texts: ROWS });
}, 60_000);
