import { defineConfig } from "vitest/config";
import { sourceResolve, weightedShardSequencer } from "../../vitest.shared.mjs";

// Recorded CI durations (seconds) for the heaviest Node test files so `--shard=1/2` / `2/2` stay balanced.
const E2EE_NODE_WEIGHTS: Record<string, number> = {
  "test/kt-round2.test.ts": 46,
  "test/node/kt-phase2.test.ts": 42,
  "test/node/review2.test.ts": 21,
  "test/node/kt-round2.test.ts": 16,
  "test/multitab.test.ts": 15,
  "test/node/migrations.test.ts": 14,
  "test/node/kt-component.test.ts": 13,
  "test/pairing.test.ts": 11,
  "test/node/migrations-recheck.test.ts": 8,
  "test/node/migrations-round5.test.ts": 7.5,
  "test/node/migrations-review.test.ts": 7,
  "test/kt-checkpoint.test.ts": 7,
  "test/node/migrations-followups.test.ts": 6.2,
  "test/node/migrations-round3.test.ts": 4.6,
  "test/node/migrations-round6.test.ts": 4.4,
  "test/client-review.test.ts": 4.4,
  "test/kt-phase2.test.ts": 3.1,
  "test/node/component.test.ts": 2.7,
  "test/kt-attacks.test.ts": 2.7,
};

/**
 * Default config, Node: every unit test (test/*.test.ts, also run in workerd) plus the Node-only ones (test/node:
 * bundle sizes, React). The real-Chromium tests (test/browser) have their own config, vitest.browser.config.ts.
 */
export default defineConfig({
  ...sourceResolve,
  esbuild: { jsx: "automatic" },
  test: {
    include: ["test/*.test.ts", "test/node/*.test.ts", "test/node/*.test.tsx"],
    environment: "node",
    testTimeout: 30_000,
    isolate: false,
    provide: { runtime: "node" },
    sequence: { sequencer: weightedShardSequencer(E2EE_NODE_WEIGHTS, 1.2) },
  },
});
