// The source of the module-level `env` of an app's `./_generated/server` (#245, server env.ts): this isolate's env from
// `cloudflare:workers`, as app code sees it (`appEnv`: the runtime's internal bindings left out). worker.ts and
// shard.ts call it at their top level (a call, not a bare import: the package is `sideEffects: false`), so it is
// installed before any app module is evaluated (the generated entry imports the runtime first) and in every isolate
// that runs functions.
import { env } from "cloudflare:workers";
import { setEnvSource } from "@freecorps/ember-server";
import { appEnv } from "./config.ts";

/** This isolate's env, for what is checked before any request. */
export const moduleEnv = (): Record<string, unknown> => env as unknown as Record<string, unknown>;

export function installModuleEnv(): void {
  setEnvSource(() => appEnv(moduleEnv()));
}
