import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../../vitest.shared.mjs";

/** `bun run bench:get-session`: Q12's local rates (bench/get-session.ts), plain Node, never part of `bun run check`. */
export default defineConfig({
  ...sourceResolve,
  test: { environment: "node", root: new URL("..", import.meta.url).pathname, include: ["bench/get-session.ts"], testTimeout: 600_000 },
});
