import { defineImport } from "@freecorps/ember-server";

/** For `import-run.ts`: a snapshot of this app as Convex would export it. The lines follow their order (`.within()`). */
export default defineImport({ route: (_table, doc) => `org:${String(doc.orgId)}` });
