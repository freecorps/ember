import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../../vitest.shared.mjs";

/**
 * `bun run bench:get-session`: Q12's local rates (bench/get-session.ts); `bun run bench:refresh-shards`: #217 c4b's
 * isolate memory and refresh cost (bench/refresh-shards.ts); `bun run bench:org-delete`: an organization's deletion at
 * 1,000 members (bench/org-delete.ts, #217 c5b3); `bun run bench:test-harness`: what a `convexTest` costs on a large schema
 * (bench/test-harness.ts). Plain Node, never part of `bun run check`. The prune bench runs in workerd:
 * bench/vitest.workerd.config.ts.
 */
export default defineConfig({
  ...sourceResolve,
  test: { environment: "node", root: new URL("..", import.meta.url).pathname, include: [process.env.AUTH_BENCH ?? "bench/get-session.ts"], testTimeout: 600_000 },
});
