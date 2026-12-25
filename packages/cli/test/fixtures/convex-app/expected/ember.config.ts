// The app's settings (`ember migrate convex`).
import { defineApp } from "@freecorps/ember-server";

export default defineApp({
  // Each file that is stored has an id of its own, as in Convex, also when the bytes are there already (they are kept once).
  // Without this, `ctx.storage.store` of bytes that the shard has answers the id of the file that has them.
  storage: { fileIds: "unique" },
});
