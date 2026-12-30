// `sentryCapture` takes `components.sentry` as an app has it: the type that codegen writes, from the component's own functions and not
// from the interface that the function declares. Checked by `tsc -b`, never run.
import { defineApp, type ActionCtx, type ComponentsApi } from "@freecorps/ember-server";
import { sentry, sentryCapture, sentryCaptureEvent, type SentryEvent } from "../src/index.ts";

const app = defineApp().use(sentry);
declare const components: ComponentsApi<typeof app>;
declare const ctx: ActionCtx;
declare const event: SentryEvent;
export const calls = () => [sentryCapture(ctx, components.sentry, new Error()), sentryCaptureEvent(ctx, components.sentry, event)];
