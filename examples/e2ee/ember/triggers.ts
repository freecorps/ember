// The epoch guard on every `.e2ee()` table (a write sealed under a superseded epoch, by a removed member or a stale
// offline client, is refused in its own transaction) and the Better Auth member triggers (a member removed in Better
// Auth becomes a pending revocation: no more keyboxes for them).
import { defineTriggers } from "@freecorps/ember-server";
import { e2eeAuthTriggers } from "@freecorps/ember-e2ee/auth";
import type { E2eeComponentApi } from "@freecorps/ember-e2ee/component";
import { e2ee } from "./e2ee";
import schema from "./schema";
import { components } from "./_generated/server";

export default defineTriggers(e2ee.epochTriggers(schema, { ...e2eeAuthTriggers(components.e2ee as unknown as E2eeComponentApi) }) as never);
