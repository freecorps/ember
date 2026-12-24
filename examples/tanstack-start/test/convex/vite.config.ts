import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [tanstackStart(), react()],
  // (Ember's packages from their sources, as in this example's own config.)
  resolve: { tsconfigPaths: true, conditions: ["@freecorps/ember-source", "module", "browser", "development|production"] },
  ssr: { noExternal: [/^@freecorps\//], resolve: { conditions: ["@freecorps/ember-source", "module", "node", "development|production"] } },
});
