import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.mjs";

export default defineConfig({
  ...sourceResolve,
  esbuild: { jsx: "automatic" },
  // Start's request helpers without its server, which loads only in an app's own build (examples/tanstack-start does).
  resolve: { ...sourceResolve.resolve, alias: { "@tanstack/react-start/server": "@tanstack/start-server-core/request-response" } },
  // (Inlined, so that test/better-auth.test.tsx can put Convex's own components over these hooks.)
  test: { environment: "happy-dom", testTimeout: 10_000, server: { deps: { inline: [/@convex-dev\/better-auth/, /@freecorps\//] } } },
});
