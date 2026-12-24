import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [tanstackStart(), react()],
  server: { port: 3000 },
  // Inside the Ember monorepo the packages are used from source; with the published packages, drop these two.
  resolve: { conditions: ["@freecorps/ember-source", "module", "browser", "development|production"] },
  ssr: { noExternal: [/^@freecorps\//], resolve: { conditions: ["@freecorps/ember-source", "module", "node", "development|production"] } },
});
