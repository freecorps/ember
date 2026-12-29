// What bounds the plan step (#223): reading a ZIP entry is one stream, and the rest can go to other threads. ROWS documents, one process.
//
//   bun --conditions=@freecorps/ember-source docs/spikes/import-at-scale/read.ts        (ROWS=300000)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReadStream } from "node:fs";
import { createInflateRaw } from "node:zlib";
import { openConvexSnapshot } from "../../../packages/cli/src/import-convex.ts";
import { ZipWriter } from "../../../packages/cli/src/zip.ts";
import { snapshot } from "../../../bench/megatenant/import-snapshot.ts";

const dir = mkdtempSync(join(tmpdir(), "ember-read-"));
try {
  const zip = join(dir, "s.zip");
  const docs = await snapshot(zip, Number(process.env.ROWS ?? 300_000), 1000);
  const snap = await openConvexSnapshot(zip);
  const timed = async (name: string, f: (text: string) => void) => {
    const t = performance.now();
    let bytes = 0;
    for (const e of snap.tables.values()) for await (const text of snap.zip.lines(e)) (bytes += text.length), f(text);
    const s = (performance.now() - t) / 1000;
    console.log(`${name}: ${Math.round(docs / s).toLocaleString("en-US")} documents/s, ${Math.round(bytes / s / 1e6)} MB/s`);
  };
  await timed("inflate and split into lines", () => {});
  await timed("the same, and JSON.parse", (x) => void JSON.parse(x));
  await snap.zip.close();
  // Inflate alone, blocks handed on as they come: what a reader that leaves the lines to its workers does.
  const w = new ZipWriter(join(dir, "one.zip"));
  const line = Buffer.from(`${JSON.stringify({ _id: "x".repeat(32), a: Array.from({ length: 20 }, (_, i) => Math.sin(i)) })}\n`.repeat(200));
  for (let i = 0; i < line.length; i += 97) line[i] = 97 + ((i * 31) % 26);
  await w.add("a", (function* () { for (let i = 0; i < 3000; i++) yield line; })());
  await w.close();
  const t = performance.now();
  let bytes = 0;
  for await (const b of createReadStream(join(dir, "one.zip"), { start: 30 + 1 + 20 }).pipe(createInflateRaw())) bytes += (b as Buffer).length;
  console.log(`inflate alone: ${Math.round(bytes / (performance.now() - t) / 1e3)} MB/s`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
