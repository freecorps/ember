// Test-only Worker: this app on workerd (Miniflare), wired the way the entry `ember dev` / `ember deploy` generates
// is (functions, triggers, components, the Better Auth Durable Object with organizations replicated into each org
// shard). The zero-access email sealer is registered by ember/ember.config.ts itself.
import { authOutbox, createEmberWorker } from "@freecorps/ember-runtime";
import { authReplicaSpec } from "@freecorps/ember-auth";
import { emberAuth } from "@freecorps/ember-auth/worker";
import app from "../ember/ember.config.ts";
import authConfig from "../ember/auth.config.ts";
import schema from "../ember/schema.ts";
import triggers from "../ember/triggers.ts";
import * as e2ee from "../ember/e2ee.ts";
import * as docs from "../ember/docs.ts";
import * as notes from "../ember/notes.ts";
import * as mail from "../ember/mail.ts";
import * as e2eeMigrate from "../ember/e2eeMigrate.ts";

export { Shard, System } from "@freecorps/ember-runtime";

const outbox = authOutbox({
  shard: "global:main",
  replicate: authReplicaSpec(authConfig, { project: "e2ee" })!,
  replication: { backoffBaseMs: 20, backoffMaxMs: 100 },
});
const auth = emberAuth(authConfig, { project: "e2ee", onUserChange: outbox.onUserChange });
export const Auth = outbox.wrap(auth.Auth);

export default createEmberWorker({
  schema,
  functions: { e2ee, docs, notes, mail, e2eeMigrate },
  app,
  auth,
  triggers,
  replicas: outbox.replicas,
  scheduler: { maxAttempts: 3, backoffBaseMs: 20, backoffMaxMs: 100 },
  files: { gcGraceMs: 60_000 },
});
