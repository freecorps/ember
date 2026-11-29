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

/**
 * gzip ceilings per entry: the sizes measured when they were set (PR 1 review round: `kc`, `expect.wkm`, limits)
 * plus ~10%. A regression past one fails here; raise a ceiling only on purpose, with the new measurement.
 *   /envelope 5.7 KiB, /seal 33.7 KiB, root (seal + open) 34.9 KiB, /crypto 44.4 KiB.
 * PR 3 (whole entries): /sigchain 39.7 KiB, /grants 50.4 KiB (scrypt and HPKE included), /keys 35.9 KiB.
 * PR 9: /kt (the client verifier: sigchains, Merkle, SMT, STHs, the witness client) 45.3 KiB.
 */
const KiB = 1024;
const CEILINGS = {
  envelope: 6.3 * KiB,
  seal: 37 * KiB,
  root: 38.5 * KiB,
  crypto: 49 * KiB,
  sigchain: 44 * KiB,
  grants: 55.5 * KiB,
  keys: 40 * KiB,
  kt: 50 * KiB,
} as const;

const report = (name: string, b: { bytes: number; gzip: number }) => console.log(`${name}: ${(b.bytes / 1024).toFixed(1)} KiB min, ${(b.gzip / 1024).toFixed(1)} KiB gzip (${b.gzip} B)`);

describe("bundle size", () => {
  it("/envelope pulls no cryptography", async () => {
    const b = await bundle(`export { e2eeEnvelopeValidator, isE2eeEnvelope } from "@freecorps/ember-e2ee/envelope";`);
    report("@freecorps/ember-e2ee/envelope", b);
    expect(b.inputs.filter((i) => i.includes("@noble"))).toEqual([]);
    expect(b.inputs.filter((i) => i.includes("e2ee/src/crypto") || i.includes("envelope-crypto") || i.includes("e2ee/src/errors"))).toEqual([]);
    expect(b.gzip).toBeLessThan(CEILINGS.envelope);
  });

  it.each([
    ["@freecorps/ember-e2ee/seal", `export { sealToPublicKey } from "@freecorps/ember-e2ee/seal";`, CEILINGS.seal],
    ["@freecorps/ember-e2ee (sealEnvelope + openEnvelope)", `export { sealEnvelope, openEnvelope } from "@freecorps/ember-e2ee";`, CEILINGS.root],
    ["@freecorps/ember-e2ee/crypto (everything)", `export * from "@freecorps/ember-e2ee/crypto";`, CEILINGS.crypto],
    ["@freecorps/ember-e2ee/sigchain (everything)", `export * from "@freecorps/ember-e2ee/sigchain";`, CEILINGS.sigchain],
    ["@freecorps/ember-e2ee/grants (everything)", `export * from "@freecorps/ember-e2ee/grants";`, CEILINGS.grants],
    ["@freecorps/ember-e2ee/keys (everything)", `export * from "@freecorps/ember-e2ee/keys";`, CEILINGS.keys],
    ["@freecorps/ember-e2ee/kt (everything)", `export * from "@freecorps/ember-e2ee/kt";`, CEILINGS.kt],
  ] as const)("%s stays under its ceiling", async (name, src, ceiling) => {
    const b = await bundle(src);
    report(name, b);
    expect(b.gzip).toBeLessThan(ceiling);
  });
});
