// The app's settings (`ember migrate convex`).
import { defineApp } from "@freecorps/ember-server";

export default defineApp({
  // What one query or mutation may read and write, as in Convex: 32,000 documents read, and 16,000 written. A document that is read
  // takes one or two rows and more, one that is written takes one for itself and one for each index, so 65,536 rows are 16,000 documents of
  // a table with three indexes. `triggerRuns` is five for each of those. (The last two are as high as Ember allows.)
  limits: { documentsRead: 32_000, rowsRead: 128_000, rowsWritten: 65_536, triggerRuns: 80_000 },
  // Files as in Convex. "unique": each file that is stored has an id of its own, also when the bytes are there already (they
  // are kept once). "keep": a file stays until `ctx.storage.delete`. Without it, one that no `v.file()` field names is
  // deleted after 24 hours. "allow": `ctx.storage.delete` deletes a file that a `v.file()` field names too. Without it, it throws.
  storage: { fileIds: "unique", unreferenced: "keep", deleteInUse: "allow" },
});
