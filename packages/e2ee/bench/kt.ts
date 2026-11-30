// Key Transparency micro-benchmark (docs/design/e2ee.md §12.2; not run in CI). For logs and maps of 1k, 10k and 100k
// leaves: building them in memory (what the log stores), then the client's cost per check: an RFC 6962 inclusion
// proof of the last leaf, a consistency proof between two sizes, and an SMT inclusion / non-inclusion proof (hashes,
// proof bytes, microseconds). The dev laptop is modest: run it under the heavy lock (AGENTS.md).
//
//   bun --conditions=@freecorps/ember-source packages/e2ee/bench/kt.ts [1000,10000,100000]
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { utf8 } from "../src/crypto/bytes.ts";
import { sha256 } from "../src/crypto/hkdf.ts";
import { merkleLeafHash, MemoryMerkleTree, verifyMerkleConsistency, verifyMerkleInclusion } from "../src/kt/merkle.ts";
import { decodeSmtProof, encodeSmtProof, MemorySmt, verifySmtProof } from "../src/kt/smt.ts";

const ITER = 2000;

function time<T>(n: number, fn: (i: number) => T): number {
  const t0 = performance.now();
  for (let i = 0; i < n; i++) fn(i);
  return ((performance.now() - t0) * 1000) / n;
}

/** The table for `sizes` (markdown rows). Also used by bench/crypto.ts (its Key Transparency section). */
export function ktTable(sizes: readonly number[]): string[] {
  const rows: string[] = ["| leaves | build log (ms) | build map (ms) | map nodes | inclusion µs (proof hashes) | consistency µs (proof hashes) | map proof µs (bytes, depth) | non-inclusion µs (bytes) |", "|---:|---:|---:|---:|---:|---:|---:|---:|"];
  for (const n of sizes) {
    const keys = Array.from({ length: n }, (_, i) => sha256(utf8(`k${i}`)));
    let t0 = performance.now();
    const log = new MemoryMerkleTree();
    for (let i = 0; i < n; i++) log.append(merkleLeafHash(keys[i]!));
    const buildLog = performance.now() - t0;
    t0 = performance.now();
    const map = new MemorySmt();
    for (let i = 0; i < n; i++) map.set(keys[i]!, sha256(keys[i]!));
    const buildMap = performance.now() - t0;

    const root = log.root();
    const leaf = log.node(0, n - 1);
    const incl = log.inclusion(n - 1);
    const from = Math.floor(n / 3) + 1;
    const cons = log.consistency(from);
    const fromRoot = log.root(from);
    const inclUs = time(ITER, () => verifyMerkleInclusion(leaf, n - 1, n, incl, root));
    const consUs = time(ITER, () => verifyMerkleConsistency(from, n, fromRoot, root, cons));

    const mroot = map.root;
    const proofs = Array.from({ length: 64 }, (_, i) => encodeSmtProof(map.prove(keys[(i * 7919) % n]!)));
    // Keys precomputed for both columns: each measures decoding and verifying only.
    const presentKeys = Array.from({ length: 64 }, (_, i) => keys[(i * 7919) % n]!);
    const absentKeys = Array.from({ length: 64 }, (_, i) => sha256(utf8(`absent${i}`)));
    const absent = absentKeys.map((k) => encodeSmtProof(map.prove(k)));
    const mapUs = time(ITER, (i) => verifySmtProof(mroot, presentKeys[i % 64]!, decodeSmtProof(proofs[i % 64]!)));
    const absUs = time(ITER, (i) => verifySmtProof(mroot, absentKeys[i % 64]!, decodeSmtProof(absent[i % 64]!)));
    const avg = (xs: Uint8Array[]) => Math.round(xs.reduce((a, x) => a + x.length, 0) / xs.length);
    const depth = Math.round(proofs.reduce((a, p) => a + decodeSmtProof(p).siblings.length, 0) / proofs.length);
    rows.push(`| ${n} | ${buildLog.toFixed(0)} | ${buildMap.toFixed(0)} | ${map.size} | ${inclUs.toFixed(1)} (${incl.length}) | ${consUs.toFixed(1)} (${cons.length}) | ${mapUs.toFixed(1)} (${avg(proofs)} B, ${depth}) | ${absUs.toFixed(1)} (${avg(absent)} B) |`);
  }
  return rows;
}

/** Whether this file is the entry script: the resolved real paths compared (not a basename: another `kt.ts` that imports it is not). */
const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

// Run directly (not when imported by bench/crypto.ts).
if (isMain) {
  const sizes = (process.argv[2] ?? "1000,10000,100000").split(",").map(Number);
  console.log(`Key Transparency micro-benchmark (${typeof Bun !== "undefined" ? `Bun ${Bun.version}` : `Node ${process.version}`}, ${ITER} checks each)\n`);
  console.log(ktTable(sizes).join("\n"));
}
