// The class takes `components.webhooks` as an app has it: the type that codegen writes, from the component's own functions and not from
// the interface that the class declares. Checked by `tsc -b`, never run.
import { defineApp, type ActionCtx, type ComponentsApi, type MutationCtx, type QueryCtx } from "@freecorps/ember-server";
import { Webhooks, webhooks, type WebhookEndpoint } from "../src/index.ts";

const app = defineApp().use(webhooks);
declare const components: ComponentsApi<typeof app>;
export const client = () => new Webhooks(components.webhooks);

// A value in a query or a mutation, a Promise in an action (#1136: every ctx passed for an action's).
declare const q: QueryCtx;
declare const m: MutationCtx;
declare const a: ActionCtx;
type Made = { endpointId: string; secret: string };
export const inMutation = (): Made => client().createEndpoint(m, { url: "https://example.com" });
export const inAction = (): Promise<Made> => client().createEndpoint(a, { url: "https://example.com" });
export const read = [client().endpoint(q, "e"), client().endpoint(m, "e")] satisfies (WebhookEndpoint | null)[];
