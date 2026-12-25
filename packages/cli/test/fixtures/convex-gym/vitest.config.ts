import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@functions": fileURLToPath(new URL("./convex", import.meta.url)),
      "@helpers": fileURLToPath(new URL("./tests/helpers", import.meta.url)),
    },
  },
  test: { name: "convex", include: ["convex/**/*.test.ts", "tests/**/*.test.ts"], server: { deps: { inline: [/convex/] } } },
});
