// Test-only Worker: the app on workerd (Miniflare). `ember dev` / `ember deploy` generate the same entry from ember/.
import { createEmberWorker } from "@freecorps/ember-runtime";
import app from "../ember/ember.config.ts";
import schema from "../ember/schema.ts";
import crons from "../ember/crons.ts";
import http from "../ember/http.ts";
import * as billing from "../ember/billing.ts";
import * as settings from "../ember/settings.ts";
import * as tenants from "../ember/tenants.ts";

export { Shard, System } from "@freecorps/ember-runtime";

export default createEmberWorker({ schema, functions: { billing, settings, tenants }, app, http, crons });
