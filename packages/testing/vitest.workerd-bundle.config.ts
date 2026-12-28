import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { BaseSequencer } from "vitest/node";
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

/** What a run of test/workerd-bundle.test.ts asks `fails` for: its files, one after the other in this order in one worker; its setup files, and whether these run in `parallel` or as a `list`. */
const asked = (process.env["EMBER_BUNDLE_FAILS"] ?? "").split(",").filter(Boolean);
const setup = (process.env["EMBER_BUNDLE_SETUP"] ?? "").split(",").filter(Boolean);
class AsAsked extends BaseSequencer {
  override async sort(files: Parameters<BaseSequencer["sort"]>[0]) {
    const at = (file: (typeof files)[number]) => asked.findIndex((name) => file.moduleId.endsWith(`/${name}.test.ts`));
    return [...files].sort((a, b) => at(a) - at(b));
  }
}

/**
 * The build of the code under test (vitest.workerd-bundle.mjs) next to Vitest's own modules: the same tests must pass on both.
 * `fails` is for test/workerd-bundle.test.ts, which runs it and reads what it says.
 */
export default defineConfig({
  ...workerdSourceResolve,
  test: {
    ...workerdTest,
    testTimeout: 30_000,
    ...(asked.length ? { fileParallelism: false, sequence: { sequencer: AsAsked, setupFiles: process.env["EMBER_BUNDLE_ORDER"] === "list" ? "list" : "parallel" } } : {}),
    projects: [
      { extends: true, plugins: [workerd()], test: { name: "modules", include, provide: { flag: false, bundled: false } } },
      { extends: true, plugins: [workerdBundle(), workerd()], test: { name: "bundle", include, provide: { flag: false, bundled: true } } },
      { extends: true, plugins: [workerdBundle(), workerd()], define: { __EMBER_BUNDLE_TEST__: "true" }, test: { name: "flag", include, provide: { flag: true, bundled: true } } },
      {
        extends: true,
        plugins: [workerdBundle(), workerd()],
        test: { name: "fails", include: asked.map((name) => `test/workerd-bundle/fails/${name}.test.ts`), isolate: asked.length < 2, setupFiles: setup.map((name) => `./test/workerd-bundle/fails/${name}.ts`) },
      },
    ],
  },
});
