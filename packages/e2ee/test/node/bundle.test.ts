/**
 * Bundle cost of each entry point (esbuild, minified, browser platform, from source). `/envelope` must stay light:
 * no `@noble/*`, no crypto module of this package. Node only (esbuild).
 */
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));

async function bundle(entry: string) {
  const r = await esbuild.build({
    stdin: { contents: entry, resolveDir: root, loader: "ts" },
    bundle: true,
    minify: true,
    write: false,
    format: "esm",
    platform: "browser",
    conditions: ["@freecorps/ember-source"],
    metafile: true,
    logLevel: "silent",
  });
  const code = r.outputFiles[0]!.contents;
  return { inputs: Object.keys(r.metafile.inputs), bytes: code.length, gzip: gzipSync(code).length };
}

describe("bundle size", () => {
  it("/envelope pulls no cryptography", async () => {
    const b = await bundle(`export { e2eeEnvelopeValidator, isE2eeEnvelope } from "@freecorps/ember-e2ee/envelope";`);
    console.log(`@freecorps/ember-e2ee/envelope: ${(b.bytes / 1024).toFixed(1)} KiB min, ${(b.gzip / 1024).toFixed(1)} KiB gzip`);
    expect(b.inputs.filter((i) => i.includes("@noble"))).toEqual([]);
    expect(b.inputs.filter((i) => i.includes("e2ee/src/crypto") || i.includes("envelope-crypto"))).toEqual([]);
    expect(b.gzip).toBeLessThan(8 * 1024);
  });

  it("/seal and the root (reported)", async () => {
    for (const [name, src] of [
      ["@freecorps/ember-e2ee/seal", `export { sealToPublicKey } from "@freecorps/ember-e2ee/seal";`],
      ["@freecorps/ember-e2ee (sealEnvelope + openEnvelope)", `export { sealEnvelope, openEnvelope } from "@freecorps/ember-e2ee";`],
      ["@freecorps/ember-e2ee/crypto (everything)", `export * from "@freecorps/ember-e2ee/crypto";`],
    ] as const) {
      const b = await bundle(src);
      console.log(`${name}: ${(b.bytes / 1024).toFixed(1)} KiB min, ${(b.gzip / 1024).toFixed(1)} KiB gzip`);
      expect(b.bytes).toBeGreaterThan(0);
    }
  });
});
