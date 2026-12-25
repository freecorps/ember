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
 * PR 4 (whole entries): /custody 60.4 KiB (the BIP-39 list is ~6 KiB of it), /custody/worker 13.5 KiB (scrypt
 *   only), /pairing 49.1 KiB, /backup 52.7 KiB, /rn 43.4 KiB (the local slot re-derives device public keys).
 * PR 5 (whole entries): /client 57.0 KiB (the plugin with sealing, opening, grants and the KT verifier's `ktCovers`),
 *   /multitab 37.1 KiB (HPKE and the keyring). The plugin's hook in `@freecorps/ember-client` itself is measured
 *   by packages/client/bench/bundle-size.ts (< 1 KiB gzip without a plugin).
 * PR 5 review round: the same minified bytes gzip ~1% larger on CI (Linux zlib) than on macOS, so ceilings are read
 *   against CI's numbers. `errors.ts` grew (the PR 5 reasons, `E2eeLocked { result }`) and every entry that pulls it
 *   grew with it: on CI /sigchain 45 096 B (past 44 KiB) -> 46 KiB; /seal 36 523 B and root 38 058 B (3.5% left) ->
 *   38 and 39.5 KiB. The others keep more than 4% on CI.
 * PR 7 (whole entry): /migrations 60.3 KiB on macOS (the runners: sealing, opening, grants, `legacy_import`, the
 *   KT wait, and the server builders of `E2eeMigrations`) -> 64 KiB. `E2eeMigrationFailed` grew errors.ts: every
 *   other entry keeps more than 4%.
 * PR 7 review rounds: /migrations 63.2 KiB on macOS after rounds 3-4, 63.9 KiB (65 468 B; CI 65 893 B, past 64 KiB)
 *   after the re-check fixes (the org-view freshness gate, the operator's grant options, `collectLegacyProofs`,
 *   `userKtProof`) -> 68 KiB (3% left on CI).
 * PR 6 (whole entries, macOS): /blind-index 12 994 B, /offline 10 378 B (the E2EE boundary, the epoch revalidation;
 *   no crypto of its own: it reseals through the client), /search 26 938 B (the server's query compiler, the FTS5
 *   core, the indexer, the hybrid merge, the encrypted persistence), /search/worker 20 173 B. /client grew with the
 *   blind-index hooks and `reseal` to 61 823 B (63 KiB ceiling kept: 4% left).
 * PR 6 review round (ceilings kept): /blind-index 13 515 B (per-index keys cached, `blindIndexQuery`), /offline
 *   11 123 B (durable parking of a refused restored mutation), /search 29 357 B (FTS5's tokenizers in JS, the heap
 *   wipe, provenance; 4% left), /search/worker 21 303 B, /client 62 141 B.
 * Merge of PR 6 into PR 7 (macOS): PR 7's `E2eeMigrationFailed` in errors.ts reaches every PR 6 entry (~200-300 B):
 *   /search 30 339 B (1.2% left under 30 KiB) -> 31 KiB, /offline 11 629 B (1.2% left) -> 12 KiB; /blind-index
 *   13 735 B, /search/worker 21 845 B, /client 62 509 B (3.1% left) keep theirs. /migrations 65 654 B (the per-index
 *   blind-index key, the R1 head checks) keeps 68 KiB (5.6% left).
 * PR 8: /files 20.3 KiB (sealing, opening, ranges, upload; AES-GCM, HKDF and SHA-256 only, no HPKE or scrypt).
 * Merge of PR 7 into PR 8 (macOS, ceilings kept): /files 21 723 B, /migrations 66 625 B (PR 8's labels in errors.ts;
 *   4.3% left), /offline 11 722 B, /search 30 359 B; the others unchanged.
 * #206 review: /offline 12 292 B on Linux CI (a restored retry keeps its parked copy across a crash; the plugin's own
 *   retry is skipped for a replacement): its ceiling 12 KiB -> 12.5 KiB.
 * #203 follow-ups (PR 3 of them): /migrations 70 205 B on macOS (the runners write EMBERF2 where the schema holds an
 *   `E2eeFileRef`: `files.ts`'s in-memory sealer and opener come in; the N3 history read of older generations), past
 *   68 KiB. The app-side dashboard helpers stay in `/component`, out of it.
 *   Linux CI's zlib packs it ~0.6% larger than macOS: 72 KiB keeps the same headroom there (~4% on macOS).
 * #195 / #203 follow-ups (PR 4 of them, KT phase 2): /kt 51 263 B on macOS (cosignature and signed-policy checks in
 *   `httpWitness`, `quorumWitness`, the gossip client `createKtGossip` and `ktGossipChannel`; the channel's `v.string()`
 *   is ~90 B of it), past 50 KiB: its ceiling is 55 KiB (~9% left). /client 63 571 B (the verifier's bundled
 *   cosignatures), under its 63 KiB ceiling (1.5% left).
 * #514: every entry reaches `v`, and /custody had 116 B left on CI. Entries that never read the envelope's validator or
 *   `paginationOptsValidator` now leave them out. The minified bytes are the same on macOS and on CI: only gzip differs,
 *   up to 1.1% larger there, so elsewhere than on Linux a size counts 1% more against its ceiling.
 * #244 slice 5 (`v.blob()` in an `.e2ee()` table), on macOS: /blobs is new, 20 317 B (sealing and opening a body with
 *   /files' format, the refused calls of the offline store): 22 KiB. /client 64 346 B (the hook points for it: the
 *   reference beside `_e2ee`, `_e2ee.bodies`, the checks that a key is in no clear argument), past 63 KiB -> 63.5 KiB (0.1% left
 *   with the 1%; 64 365 B with what a descriptor may claim). /offline 12 944 B (its hook points, the order of restored calls, #782, and a
 *   refusal that `onResult` gets), past 12.5 KiB -> 13 KiB (1.8% left).
 *   #788 (a restored call waits for its own org, runs once with several tabs, and is never written over a later one): 13 676 B, past 13 KiB
 *   -> 13.5 KiB (1.1% left, 0.1% with the 1%). An app without such a field does not load /blobs.
 *   Its bodies in the data migrations: /migrations 75 480 B (sealing and opening them, batches cut by what they send, that wait while R2 is behind), past 72 KiB ->
 *   75 KiB (0.7% left with the 1%); it runs on the operator's machine. In `.ember-backup`: /backup 57 780 B, its ceiling stays.
 * #691 (the encoders refuse what JSON would make `{}` of, by name): /offline 13 766 B, past 13.5 KiB with the 1% -> 13.6 KiB
 *   (1.2% left, 0.2% with the 1%). /custody 67 396 B and /client 64 317 B stay under theirs.
 * #793 (a restored edit is never written over a later one, whichever of them was sealed, sent, parked or refused first, in any tab):
 *   /offline 14 520 B, past 13.6 KiB -> 14.4 KiB (1.5% left, 0.5% with the 1%). It takes `unsafeRef` from ember-values now, not from
 *   ember-client, whose `import()` chunks kept what the entry does not use: ~2 KiB minified. /client 64 379 B stays under its own (1 B left with the 1%).
 * What existed twice is gone (the base64url of grants.ts and sigchain.ts, the required fields that errors.ts listed beside its
 *   validators): 80-350 B less in almost every entry, /client 64 134 B (0.4% left with the 1%). No ceiling moved.
 */
const KiB = 1024;
/** This machine's gzip size as CI would measure it, nearly. */
const onCi = (gzip: number) => (process.platform === "linux" ? gzip : Math.ceil(gzip * 1.01));
const CEILINGS = {
  envelope: 6.3 * KiB,
  seal: 38 * KiB,
  root: 39.5 * KiB,
  crypto: 49 * KiB,
  sigchain: 46 * KiB,
  grants: 55.5 * KiB,
  keys: 40 * KiB,
  kt: 55 * KiB,
  custody: 66.5 * KiB,
  custodyWorker: 15 * KiB,
  pairing: 54 * KiB,
  backup: 58 * KiB,
  rn: 48 * KiB,
  client: 63.5 * KiB,
  multitab: 41 * KiB,
  migrations: 75 * KiB,
  blindIndex: 14.5 * KiB,
  offline: 14.4 * KiB,
  search: 31 * KiB,
  searchWorker: 22.5 * KiB,
  files: 22.5 * KiB,
  blobs: 22 * KiB,
} as const;

const report = (name: string, b: { bytes: number; gzip: number }) => console.log(`${name}: ${(b.bytes / 1024).toFixed(1)} KiB min, ${(b.gzip / 1024).toFixed(1)} KiB gzip (${b.gzip} B)`);

describe("bundle size", () => {
  it("/search and /search/worker pull no SQLite build and no Node API (the app's Worker brings sqlite-wasm)", async () => {
    for (const e of ["search", "search/worker", "offline"]) {
      const b = await bundle(`export * from "@freecorps/ember-e2ee/${e}";`);
      expect(b.inputs.filter((i) => i.includes("sqlite-wasm") || i.startsWith("node:")), e).toEqual([]);
    }
  });

  it("/envelope pulls no cryptography", async () => {
    const b = await bundle(`export { e2eeEnvelopeValidator, isE2eeEnvelope } from "@freecorps/ember-e2ee/envelope";`);
    report("@freecorps/ember-e2ee/envelope", b);
    expect(b.inputs.filter((i) => i.includes("@noble"))).toEqual([]);
    expect(b.inputs.filter((i) => i.includes("e2ee/src/crypto") || i.includes("envelope-crypto") || i.includes("e2ee/src/errors"))).toEqual([]);
    expect(onCi(b.gzip)).toBeLessThan(CEILINGS.envelope);
  });

  it.each([
    ["@freecorps/ember-e2ee/seal", `export { sealToPublicKey } from "@freecorps/ember-e2ee/seal";`, CEILINGS.seal],
    ["@freecorps/ember-e2ee (sealEnvelope + openEnvelope)", `export { sealEnvelope, openEnvelope } from "@freecorps/ember-e2ee";`, CEILINGS.root],
    ["@freecorps/ember-e2ee/crypto (everything)", `export * from "@freecorps/ember-e2ee/crypto";`, CEILINGS.crypto],
    ["@freecorps/ember-e2ee/sigchain (everything)", `export * from "@freecorps/ember-e2ee/sigchain";`, CEILINGS.sigchain],
    ["@freecorps/ember-e2ee/grants (everything)", `export * from "@freecorps/ember-e2ee/grants";`, CEILINGS.grants],
    ["@freecorps/ember-e2ee/keys (everything)", `export * from "@freecorps/ember-e2ee/keys";`, CEILINGS.keys],
    ["@freecorps/ember-e2ee/kt (everything)", `export * from "@freecorps/ember-e2ee/kt";`, CEILINGS.kt],
    ["@freecorps/ember-e2ee/custody (everything)", `export * from "@freecorps/ember-e2ee/custody";`, CEILINGS.custody],
    ["@freecorps/ember-e2ee/custody/worker", `export * from "@freecorps/ember-e2ee/custody/worker";`, CEILINGS.custodyWorker],
    ["@freecorps/ember-e2ee/pairing (everything)", `export * from "@freecorps/ember-e2ee/pairing";`, CEILINGS.pairing],
    ["@freecorps/ember-e2ee/backup (everything)", `export * from "@freecorps/ember-e2ee/backup";`, CEILINGS.backup],
    ["@freecorps/ember-e2ee/rn (everything)", `export * from "@freecorps/ember-e2ee/rn";`, CEILINGS.rn],
    ["@freecorps/ember-e2ee/client (everything)", `export * from "@freecorps/ember-e2ee/client";`, CEILINGS.client],
    ["@freecorps/ember-e2ee/multitab", `export * from "@freecorps/ember-e2ee/multitab";`, CEILINGS.multitab],
    ["@freecorps/ember-e2ee/migrations (everything)", `export * from "@freecorps/ember-e2ee/migrations";`, CEILINGS.migrations],
    ["@freecorps/ember-e2ee/blind-index", `export * from "@freecorps/ember-e2ee/blind-index";`, CEILINGS.blindIndex],
    ["@freecorps/ember-e2ee/blobs", `export * from "@freecorps/ember-e2ee/blobs";`, CEILINGS.blobs],
    ["@freecorps/ember-e2ee/offline", `export * from "@freecorps/ember-e2ee/offline";`, CEILINGS.offline],
    ["@freecorps/ember-e2ee/search (everything)", `export * from "@freecorps/ember-e2ee/search";`, CEILINGS.search],
    ["@freecorps/ember-e2ee/search/worker", `export * from "@freecorps/ember-e2ee/search/worker";`, CEILINGS.searchWorker],
    ["@freecorps/ember-e2ee/files (everything)", `export * from "@freecorps/ember-e2ee/files";`, CEILINGS.files],
  ] as const)("%s stays under its ceiling", async (name, src, ceiling) => {
    const b = await bundle(src);
    report(name, b);
    expect(onCi(b.gzip)).toBeLessThan(ceiling);
  });
});
