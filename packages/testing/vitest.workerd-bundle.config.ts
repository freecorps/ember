import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { workerdSourceResolve, workerdTest } from "../../vitest.shared.mjs";
import { bundleRule, workerdBundle } from "../../vitest.workerd-bundle.mjs";

const workerd = () =>
  cloudflareTest({
    main: "./test/workerd-bundle/worker.ts",
    miniflare: {
      modulesRules: [bundleRule],
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: { COUNTER: { className: "Counter", useSQLite: true } },
    },
  });
const include = ["test/workerd-bundle/*.test.ts"];

/**
 * The build of the code under test (vitest.workerd-bundle.mjs) next to Vitest's own modules: the same tests must pass on both.
 * `fails` is for test/workerd-bundle.test.ts, which runs it and reads what it says.
 */
export default defineConfig({
  ...workerdSourceResolve,
  test: {
    ...workerdTest,
    testTimeout: 30_000,
    projects: [
      { extends: true, plugins: [workerd()], test: { name: "modules", include, provide: { flag: false, bundled: false } } },
      { extends: true, plugins: [workerdBundle(), workerd()], test: { name: "bundle", include, provide: { flag: false, bundled: true } } },
      { extends: true, plugins: [workerdBundle(), workerd()], define: { __EMBER_BUNDLE_TEST__: "true" }, test: { name: "flag", include, provide: { flag: true, bundled: true } } },
      { extends: true, plugins: [workerdBundle(), workerd()], test: { name: "fails", include: process.env["EMBER_BUNDLE_FAILS"] ? [`test/workerd-bundle/fails/${process.env["EMBER_BUNDLE_FAILS"]}.test.ts`] : [] } },
    ],
  },
});
