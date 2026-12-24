/** The workerd test app: installs of the email component whose zero-access key queries are the app's (given-app.ts). */
import { createEmberWorker } from "@freecorps/ember-runtime";
import { email } from "../../src/index.ts";
import { appWith, keys, schema, setup } from "../given-app.ts";

export { Shard } from "@freecorps/ember-runtime";
export default createEmberWorker({ schema, functions: { keys, setup }, app: appWith(email) });
