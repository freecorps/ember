// What an isolate of the runtime holds (build.ts makes one file of it).
import { createEmberWorker } from "@freecorps/ember-runtime";
import { functions, schema } from "./app.ts";

export { Shard } from "@freecorps/ember-runtime";
export const worker = (config: object) => createEmberWorker({ schema, functions, ...config });
