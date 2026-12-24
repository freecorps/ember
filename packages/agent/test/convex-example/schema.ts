import { defineSchema } from "@freecorps/ember-server";
import usageTables from "./usage_tracking/tables.ts";
// Without the example's RAG.
export default defineSchema({ tables: { ...usageTables } });
