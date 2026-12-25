// Local UI development only: `bun run dev` serves the SPA and proxies /api to a running dashboard Worker
// (EMBER_DASHBOARD_URL, e.g. https://ember-dashboard.<sub>.workers.dev). Deploys bundle with esbuild (`ember dashboard deploy`).
import { defaultClientConditions, defineConfig } from "vite";

export default defineConfig({
  resolve: { conditions: ["@freecorps/ember-source", ...defaultClientConditions] },
  esbuild: { jsx: "automatic" },
  server: { proxy: { "/api": { target: process.env.EMBER_DASHBOARD_URL ?? "http://localhost:8788", changeOrigin: true } } },
});
