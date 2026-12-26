// The app's settings (`ember migrate convex`).
import { defineApp } from "@freecorps/ember-server";

export default defineApp({
  // Files as in Convex. "unique": each file that is stored has an id of its own, also when the bytes are there already (they
  // are kept once). "keep": a file stays until `ctx.storage.delete`. Without it, one that no `v.file()` field names is
  // deleted after 24 hours. "allow": `ctx.storage.delete` deletes a file that a `v.file()` field names too. Without it, it throws.
  storage: { fileIds: "unique", unreferenced: "keep", deleteInUse: "allow" },
});
