// Data migrations (`ember e2ee migrate`, docs/design/e2ee.md §7.2). The CLI (and `runClientMigration`) call these
// functions by this module's name. The server-side `encrypt` uses only the scope's PUBLIC key (zero-access, `hpke-*`);
// everything else (`encrypt` into `scope-aes-gcm`, `decrypt`, `rekey`, `upgrade-pq`...) runs where the keys are.
import { E2eeMigrations } from "@freecorps/ember-e2ee/migrations";
import type { E2eeComponentApi } from "@freecorps/ember-e2ee/component";
import { Workpool } from "@freecorps/ember-workpool";
import { e2ee } from "./e2ee";
import { components } from "./_generated/server";
import { e2eeClientManifest } from "@freecorps/ember-server";
import schema from "./schema";

const migrations = new E2eeMigrations(components.e2ee as unknown as E2eeComponentApi, {
  e2ee,
  // The tables of the schema (what `ember/_generated/e2ee` holds too; that file is generated from these modules).
  manifest: e2eeClientManifest(schema.manifest.tables as never, []),
  module: "e2eeMigrate",
  pool: new Workpool(components.e2eeMigrations as never, { maxParallelism: 1 }) as never,
});

export const { start, status, list, pause, resume, cancel, step, commit, batch, apply, applyOne, appendLegacy, legacyProofs, orgLinks, userLinks, userKtProof, ktProof, keyboxes, scopeKey, readFile, writeFile, deleteFile, readBody } = migrations.functions();
