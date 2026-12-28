import { createRequire } from "node:module";
import { builtinModules } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { buildSync } from "esbuild";
import { defineConfig } from "vitest/config";
import { weightedShardSequencer, workerdSourceResolve, workerdTest } from "../../vitest.shared.mjs";
import { bundleRule, workerdBundle } from "../../vitest.workerd-bundle.mjs";

// Recorded durations (seconds, including cold-import cost for isolated files) so `--shard=1/2` / `2/2` stay balanced.
const AUTH_WEIGHTS: Record<string, number> = {
  "test/alarm-invariant.test.ts": 37,
  "test/refresh-spill.test.ts": 10.5,
  "test/directory.test.ts": 10,
  "test/rerun.test.ts": 9,
  "test/flows.test.ts": 8,
  "test/shards.test.ts": 7,
  "test/get-session-disabled.test.ts": 7,
  "test/stub.test.ts": 6,
  "test/refresh-live-count.test.ts": 5,
  "test/refresh-worker.test.ts": 3.5,
  "test/refresh-feed.test.ts": 3,
  "test/adapter.test.ts": 3,
  "test/refresh-grant.test.ts": 2.8,
  "test/rate-limit.test.ts": 2,
  "test/refresh-keys.test.ts": 1.5,
  // The plugin flows: with several files at a time, the longest have to start first.
  "test/plugins/ended-session.test.ts": 39,
  "test/plugins/commands-shards.test.ts": 29,
  "test/plugins/auth-restore.test.ts": 25,
  "test/plugins/auth-admin.test.ts": 20,
  "test/plugins/sign-in-methods.test.ts": 17,
  "test/plugins/commands.test.ts": 16,
  "test/plugins/commands-tenant.test.ts": 10,
  "test/plugins/init-hides.test.ts": 6.5,
  "test/plugins/sso.test.ts": 6.5,
  "test/plugins/session-events.test.ts": 6,
  "test/plugins/slow-targets.test.ts": 4.5,
};

/**
 * samlify (the sso plugin's SAML library) is CommonJS, and the test runner's module fallback resolves its bare
 * `require("xml")` (the npm package) to its own sibling `build/src/xml.js`. A wrangler build bundles it with esbuild,
 * which resolves it right; the plugin tests do the same: one ESM bundle, aliased below, with Node's built-ins handed to
 * its `require` from `node:*` imports (nodejs_compat).
 */
function bundleSamlify(): string {
  const outfile = join(dirname(fileURLToPath(import.meta.url)), "node_modules/.cache/ember-test/samlify.mjs");
  const used = ["buffer", "crypto", "events", "fs", "path", "stream", "string_decoder", "url", "util", "zlib"];
  const banner = [
    ...used.map((m) => `import * as __node_${m} from "node:${m}";`),
    `const __node = { ${used.map((m) => `${m}: __node_${m}.default ?? __node_${m}`).join(", ")} };`,
    `const require = (m) => { const k = m.replace(/^node:/, ""); if (k in __node) return __node[k]; throw new Error("samlify bundle: no built-in " + m); };`,
  ].join("\n");
  buildSync({
    entryPoints: [createRequire(import.meta.url).resolve("samlify")],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile,
    external: [...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
    banner: { js: banner },
    logLevel: "error",
  });
  return outfile;
}

// `EMBER_FEED_COUNT_ROWS=12960000`: the feed's live count at its full limit (refresh-live-count.test.ts).
// `EMBER_LIVE_TURNSTILE=1`: test/turnstile.test.ts against Cloudflare's live siteverify instead of its local fake (#265).
const authTestBindings = {
  EMBER_FEED_COUNT_ROWS: process.env.EMBER_FEED_COUNT_ROWS ?? "",
  EMBER_LIVE_TURNSTILE: process.env.EMBER_LIVE_TURNSTILE ?? "",
};

// Files that exercise multi-shard Auth DOs (AUTH_SHARDS / AUTH_RERUN) or evict the default "auth" DO and therefore
// require fresh DO/storage isolation.
const ISOLATED_AUTH = [
  "test/alarm-invariant.test.ts",
  "test/directory.test.ts",
  "test/flows.test.ts",
  "test/org-endpoints.test.ts",
  "test/org-refs.test.ts",
  "test/org-many-members.test.ts",
  "test/refresh-shards.test.ts",
  "test/rerun.test.ts",
  "test/shards.test.ts",
  "test/shards-option.test.ts",
  "test/shards-routing.test.ts",
  "test/shards-status.test.ts",
  "test/shards-status-writes.test.ts",
  "test/shards-keys.test.ts",
  "test/shards-users.test.ts",
  "test/shards-walk.test.ts",
  "test/stub.test.ts",
];

// Two workerd Workers: the package's own (test/worker.ts, Auth DOs only) and the plugin flows (test/plugins/worker.ts:
// a whole Ember app, Shard + System + an Auth DO with sso, scim, oauthProvider, passkey, apiKey, stripe and expo, and the
// first-party plugins of `better-auth/plugins` from anonymous to siwe: test/plugins/auth.config.ts).
// test/node runs in plain Node (vitest.node.config.ts): neither project includes it.
// `bun run test` runs the two one after the other (package.json).
// Exported for the workerd benches (bench/vitest.workerd.config.ts), which run test/worker.ts too.
export const samlify = bundleSamlify();

export default defineConfig({
  ...workerdSourceResolve,
  test: {
    ...workerdTest,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Each worker has a workerd and its storage to itself: files side by side share nothing. (Those that one worker runs one after the
    // other share both, but in the projects with `isolate`.) `bun run check` gives each project two slots (scripts/check.ts).
    fileParallelism: true,
    maxWorkers: process.env.CI ? 4 : 2,
    isolate: false,
    sequence: { sequencer: weightedShardSequencer(AUTH_WEIGHTS, 0.5) },
    projects: [
      {
        extends: true,
        plugins: [workerdBundle(), cloudflareTest({ wrangler: { configPath: "./wrangler.test.jsonc" }, miniflare: { modulesRules: [bundleRule], bindings: authTestBindings } })],
        // samlify for the sso plugin of `AUTH_RERUN` (#217 c3b's SAML sign-in across shards, test/rerun.test.ts).
        // Start's request helpers without its server, which loads only in an app's own build (examples/tanstack-start does).
        resolve: { alias: { samlify, "@tanstack/react-start/server": "@tanstack/start-server-core/request-response" } },
        test: {
          name: "auth",
          include: ["test/*.test.ts", "test/cut/*.test.ts"],
          exclude: ISOLATED_AUTH,
          server: { deps: { inline: ["@better-auth/sso"] } },
        },
      },
      {
        extends: true,
        plugins: [workerdBundle(), cloudflareTest({ wrangler: { configPath: "./wrangler.test.jsonc" }, miniflare: { modulesRules: [bundleRule], bindings: authTestBindings } })],
        resolve: {
          alias: [
            { find: "samlify", replacement: samlify },
            // The app's client (refresh-shards.test.ts) looks for a device's modules, and does without them here.
            { find: /^(react-native|@react-native-[\w-]+\/[\w-]+|expo-[\w-]+)$/, replacement: join(dirname(fileURLToPath(import.meta.url)), "test/no-device.ts") },
          ],
        },
        test: {
          name: "auth-isolated",
          isolate: true,
          include: ISOLATED_AUTH,
          server: { deps: { inline: ["@better-auth/sso"] } },
        },
      },
      {
        extends: true,
        plugins: [workerdBundle(), cloudflareTest({ wrangler: { configPath: "./wrangler.plugins.jsonc" }, miniflare: { modulesRules: [bundleRule] } })],
        resolve: { alias: { samlify } },
        test: { name: "plugins", include: ["test/plugins/*.test.ts"], server: { deps: { inline: ["@better-auth/sso"] } } },
      },
    ],
  },
});
