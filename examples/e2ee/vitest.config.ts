import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { workerdSourceResolve, workerdTest } from "../../vitest.shared.mjs";
import { createDns } from "./test/dns.ts";

/** The DNS-over-HTTPS resolver `mail.verifyDomain` asks (a fake in Node: every outbound fetch lands here). */
const dns = createDns();

// The workerd suite (test/*.test.ts): the app's real Worker with real Durable Objects, R2 and Better Auth. The browser
// suite (test/browser, real Chromium against a real local runtime) has its own config: vitest.browser.config.ts.
export default defineConfig({
  ...workerdSourceResolve,
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: {
        bindings: { EMBER_ADMIN_TOKEN: "admin-secret", EMBER_PROJECT: "e2ee", EMBER_ENV: "test" },
        outboundService: async (request: any) => (await dns.handler(request as Request)) as any,
      },
    }),
  ],
  test: { ...workerdTest, include: ["test/*.test.ts"], testTimeout: 60_000, hookTimeout: 60_000, fileParallelism: false },
});
