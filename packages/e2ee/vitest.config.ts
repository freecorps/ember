import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vitest/config";
import { sourceResolve, weightedShardSequencer } from "../../vitest.shared.mjs";

// Durations (seconds, 4 workers on a laptop) of the heaviest Node test files so `--shard=1/2` / `2/2` stay balanced.
const E2EE_NODE_WEIGHTS: Record<string, number> = {
  "test/kt-round2.test.ts": 23.9,
  "test/node/kt-phase2.test.ts": 17.9,
  "test/node/offline-orgs.test.ts": 11.5,
  "test/node/review2.test.ts": 11.1,
  "test/pairing.test.ts": 10,
  "test/node/kt-round2.test.ts": 8.5,
  "test/node/migrations-bodies.test.ts": 7.6,
  "test/node/offline-order.test.ts": 7,
  "test/node/migrations.test.ts": 6.1,
  "test/node/kt-component.test.ts": 5.4,
  "test/node/migrations-recheck.test.ts": 5.2,
  "test/multitab.test.ts": 4.3,
  "test/node/blobs-offline.test.ts": 4.2,
  "test/node/migrations-files.test.ts": 3.8,
  "test/kt-checkpoint.test.ts": 3.4,
  "test/ids.test.ts": 3.4,
  "test/client-review.test.ts": 3.1,
  "test/node/links-oracle.test.ts": 2.6,
  "test/node/migrations-round3.test.ts": 2.5,
  "test/node/migrations-followups.test.ts": 2.3,
  "test/node/migrations-round6.test.ts": 2.1,
};

const NOBLE_ONCE: Record<string, string> = {
  "@noble/curves/ed25519.js": fileURLToPath(new URL("./test/node/noble-once/ed25519.ts", import.meta.url)),
  "@noble/post-quantum/ml-dsa.js": fileURLToPath(new URL("./test/node/noble-once/ml-dsa.ts", import.meta.url)),
};
/**
 * The signature library with its pure functions answered once per input (`test/node/noble-once/once.ts`), and its Ed25519
 * signatures made by Node.
 * `EMBER_TESTS_FULL=1`: the package gets the library itself.
 */
const nobleOnce: Plugin = {
  name: "ember-noble-once",
  enforce: "pre",
  resolveId: (id, importer) => (importer?.includes("/noble-once/") ? null : (NOBLE_ONCE[id] ?? null)),
};

/**
 * Default config, Node: every unit test (test/*.test.ts, also run in workerd) plus the Node-only ones (test/node:
 * bundle sizes, React). The real-Chromium tests (test/browser) have their own config, vitest.browser.config.ts.
 */
export default defineConfig({
  ...sourceResolve,
  plugins: process.env.EMBER_TESTS_FULL === "1" ? [] : [nobleOnce],
  esbuild: { jsx: "automatic" },
  test: {
    include: ["test/*.test.ts", "test/node/*.test.ts", "test/node/*.test.tsx"],
    environment: "node",
    testTimeout: 30_000,
    isolate: false,
    provide: { runtime: "node" },
    sequence: { sequencer: weightedShardSequencer(E2EE_NODE_WEIGHTS, 0.5) },
  },
});
