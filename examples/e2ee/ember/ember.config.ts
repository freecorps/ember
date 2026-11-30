// The components this app installs:
//   - e2ee: the org's sigchain, keyboxes, grants, the user directory and vaults (tables in each org shard + global:main);
//   - e2eeMigrations: the workpool the data migrations run their server-side steps on (`ember e2ee migrate`);
//   - email: mailboxes and inbound mail; `zeroAccess.key` makes the Worker seal every inbound message to the
//     mailbox's PUBLIC key before anything is stored (the sealer below is code, so it is registered, not configured:
//     here, at module scope, since the entry `ember dev` / `ember deploy` generates imports this file).
// The `e2ee-pair:*` ephemeral channel carries device pairing (QR + SAS): nothing of it is written to SQLite.
import { createFunctionHandle, defineApp } from "@freecorps/ember-server";
import { e2eeComponent, e2eeMigrationsDashboard } from "@freecorps/ember-e2ee/component";
import { pairingChannel } from "@freecorps/ember-e2ee/pairing";
import { email, setEmailZeroAccess } from "@freecorps/ember-email";
import { zeroAccessInbound } from "@freecorps/ember-email/e2ee";
import { workpool } from "@freecorps/ember-workpool";
import { internal } from "./_generated/api";

setEmailZeroAccess(zeroAccessInbound());

export default defineApp({
  channels: { "e2ee-pair:*": pairingChannel() },
  // The data migrations' jobs of the shard picked in the dashboard, with start / resume / pause / cancel as row
  // actions (each destructive: typed confirmation on protected environments). The component's own E2EE screen
  // (pause / cancel only) is there too.
  dashboard: e2eeMigrationsDashboard({
    list: internal.e2eeMigrate.list,
    start: internal.e2eeMigrate.start,
    resume: internal.e2eeMigrate.resume,
    pause: internal.e2eeMigrate.pause,
    cancel: internal.e2eeMigrate.cancel,
  }),
})
  .use(e2eeComponent)
  .use(workpool, { name: "e2eeMigrations" })
  // requireSealed: a mailbox with no key row is refused, never stored in clear (this app has no plaintext mailboxes).
  .use(email, { config: { zeroAccess: { key: createFunctionHandle(internal.mail.zeroKey), requireSealed: true } } });
