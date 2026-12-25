import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { workerdSourceResolve, workerdTest } from "../../vitest.shared.mjs";

/** The end of a test file in workerd (vitest.workerd-setup.mjs, in every workerd suite): objects whose alarms go on. */
export default defineConfig({
  ...workerdSourceResolve,
  plugins: [
    cloudflareTest({
      main: "./test/file-end/worker.ts",
      miniflare: {
        compatibilityDate: "2026-10-01",
        compatibilityFlags: ["nodejs_compat"],
        durableObjects: { TICKER: { className: "Ticker", useSQLite: true } },
      },
    }),
  ],
  test: { ...workerdTest, include: ["test/file-end/**/*.test.ts"], testTimeout: 30_000 },
});
