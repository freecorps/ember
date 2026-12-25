import { createEmberWorker } from "@freecorps/ember-runtime";
import { functions, schema } from "../app.ts";

export { Shard } from "@freecorps/ember-runtime";
export default createEmberWorker({ schema, functions });
